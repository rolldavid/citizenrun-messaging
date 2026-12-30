import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Tx } from './database.ts';
import { createGroup, groupRooms, transferGroup } from './groups.ts';
import type { Sanction } from './sanctions.ts';
import { liftSanction, liftSanctionsOfKind, listSanctions, memberSanctions } from './sanctions.ts';
import { lockRoom } from './send.ts';
import { testDatabase } from './testing/database.ts';
import {
  MINUTE_MS,
  NOW,
  discussionOf,
  enter,
  host,
  later,
  leave,
  seats,
  send,
  toldOf,
  user,
  waiting,
} from './testing/world.ts';

const db = testDatabase();
const { applySanction } = memberSanctions(host);
const { acceptInvitation, inviteToGroup } = groupRooms(host);

const BAN: Sanction = { kind: 'ban' };
const readOnly = (until: Date | null = null): Sanction => ({ kind: 'read_only', until });

const putIn = (tx: Tx, roomId: string, userId: string, sanction: Sanction, now = NOW) =>
  applySanction(tx, { roomId, userId, sanction, reason: 'harassment', adminId: null, now });

const put = (roomId: string, userId: string, sanction: Sanction, now = NOW) =>
  db().transaction((tx) => putIn(tx, roomId, userId, sanction, now));

const lift = (sanctionId: string) =>
  db().transaction((tx) => liftSanction(tx, { sanctionId, adminId: null, now: NOW }));

type Member = { status: string; role: string; ref: string };

async function memberOf(roomId: string, userId: string): Promise<Member | undefined> {
  const [row] = await db().execute<Member>(
    sql`select status, role, ref from room_members
        where room_id = ${roomId}::uuid and user_id = ${userId}::uuid`,
    'objects',
  );
  return row;
}

/** What stands against a person in a room now. */
async function standing(roomId: string, userId: string): Promise<string[]> {
  const rows = await listSanctions(db(), { userId, limit: 50 });
  return rows
    .filter((row) => row.roomId === roomId && row.liftedAt === null)
    .map((row) => `${row.kind} ${row.until ?? 'for good'}`);
}

const outOf = async (userId: string) =>
  (await toldOf(db(), userId)).filter((note) => 't' in note && note.t === 'room_out');

async function invite(roomId: string, inviterId: string, userId: string): Promise<string> {
  const asked = await db().transaction((tx) =>
    inviteToGroup(tx, {
      roomId,
      inviterId,
      invitees: [{ userId, silent: false, reaches: true }],
      now: NOW,
    }),
  );
  return asked === null || asked === 'full' ? '' : (asked.sent[0]?.id ?? '');
}

const accept = (invitationId: string, userId: string) =>
  db().transaction((tx) =>
    acceptInvitation(tx, { invitationId, userId, joinsOpen: true, now: NOW }),
  );

/** A group of its owner and the others, who came in this order. */
async function groupOf(ownerId: string, ...others: string[]): Promise<string> {
  const roomId = randomUUID();
  await db().transaction((tx) =>
    createGroup(tx, { roomId, ownerId, name: 'Fixture group', now: NOW }),
  );
  for (const other of others) {
    await accept(await invite(roomId, ownerId, other), other);
  }
  return roomId;
}

describe('a ban', () => {
  it('frees the seat and keeps the person out by every way until it is lifted', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId, subject } = await discussionOf(db(), [ann, ben]);
    expect(await put(roomId, ann, BAN)).toBe('sanctioned');
    expect(await memberOf(roomId, ann)).toMatchObject({ status: 'removed' });
    expect(await seats(db(), roomId)).toBe(1);
    for (const source of ['discuss', 'follow', 'fill_in'] as const) {
      expect((await enter(db(), subject, ann, { source })).state).toBe('unavailable');
    }
    expect(await put(roomId, ann, BAN)).toBe('unchanged');
    // The open apps of that person hear of it, once.
    expect(await outOf(ann)).toEqual([{ u: ann, t: 'room_out', r: roomId }]);

    const [row] = await listSanctions(db(), { roomId, limit: 10 });
    expect(row).toMatchObject({
      userId: ann,
      kind: 'ban',
      until: null,
      reason: 'harassment',
      createdAt: NOW.toISOString(),
      liftedAt: null,
    });
    const of = { roomId, userId: ann, kind: 'ban', reason: 'harassment' };
    expect(await lift(row?.id ?? '')).toEqual({ outcome: 'lifted', ...of });
    expect(await lift(row?.id ?? '')).toEqual({ outcome: 'already_lifted' });
    expect(await lift(randomUUID())).toEqual({ outcome: 'not_found' });
    // Only the person's own Discuss leads back.
    expect((await enter(db(), subject, ann, { source: 'follow' })).state).toBe('unavailable');
    expect((await enter(db(), subject, ann)).state).toBe('joined');
  });

  it('of somebody who had left leaves them left, and frees no second seat', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await leave(db(), roomId, ann, 1);
    expect(await put(roomId, ann, BAN)).toBe('sanctioned');
    expect((await memberOf(roomId, ann))?.status).toBe('left');
    expect(await seats(db(), roomId)).toBe(1);
    // The Leave has told their apps already.
    expect(await outOf(ann)).toHaveLength(1);
  });

  it('of nobody, or in no room, is not put down', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    expect(await put(roomId, randomUUID(), BAN)).toBe('not_found');
    expect(await put(randomUUID(), ann, BAN)).toBe('not_found');
  });

  it('put down by many at once stands once, and frees one seat', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const answers = await Promise.all(Array.from({ length: 8 }, () => put(roomId, ann, BAN)));
    expect(answers.filter((answer) => answer === 'sanctioned')).toHaveLength(1);
    expect(answers.filter((answer) => answer === 'unchanged')).toHaveLength(7);
    expect(await standing(roomId, ann)).toEqual(['ban for good']);
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('lets nobody in who was at the door when it was put down', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId, subject } = await discussionOf(db(), [ben]);
    let coming: ReturnType<typeof enter> | undefined;
    await db().transaction(async (tx) => {
      await putIn(tx, roomId, ann, BAN);
      coming = enter(db(), subject, ann);
      await waiting(db());
    });
    expect((await coming)?.state).toBe('unavailable');
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('puts out who came in while it waited', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ben]);
    let banned: ReturnType<typeof put> | undefined;
    await db().transaction(async (tx) => {
      // As a join does: under the seats alone.
      await tx.execute(
        sql`select 1 from room_seats where room_id = ${roomId}::uuid for no key update`,
      );
      await tx.execute(
        sql`insert into room_members (room_id, user_id, entry)
            values (${roomId}::uuid, ${ann}::uuid, 'discuss')`,
      );
      await tx.execute(
        sql`update room_seats set active_count = active_count + 1 where room_id = ${roomId}::uuid`,
      );
      banned = put(roomId, ann, BAN);
      await waiting(db());
    });
    expect(await banned).toBe('sanctioned');
    expect((await memberOf(roomId, ann))?.status).toBe('removed');
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('of the owner gives the group to the admin of longest standing', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann, ben, cam);
    await db().execute(sql`update room_members set role = 'admin' where user_id = ${cam}::uuid`);
    await put(roomId, ann, BAN);
    expect(await memberOf(roomId, ann)).toMatchObject({ status: 'removed', role: 'member' });
    expect((await memberOf(roomId, cam))?.role).toBe('owner');
    expect(await seats(db(), roomId)).toBe(2);
  });

  it('of an owner who is just giving the group away leaves it one owner', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann, ben, cam);
    const toRef = (await memberOf(roomId, cam))?.ref ?? '';
    let banned: ReturnType<typeof put> | undefined;
    await db().transaction(async (tx) => {
      await transferGroup(tx, { roomId, actorId: ann, toRef, now: NOW });
      banned = put(roomId, ann, BAN);
      await waiting(db());
    });
    expect(await banned).toBe('sanctioned');
    expect((await memberOf(roomId, ann))?.status).toBe('removed');
    expect((await memberOf(roomId, cam))?.role).toBe('owner');
    expect((await memberOf(roomId, ben))?.role).toBe('member');
    expect(await seats(db(), roomId)).toBe(2);
  });

  it('ends an invitation that waits, and one that slipped through opens nothing', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    const invitationId = await invite(roomId, ann, ben);
    await put(roomId, ben, BAN);
    const [ended] = await db().execute<{ status: string }>(
      sql`select status from room_invitations where id = ${invitationId}::uuid`,
      'objects',
    );
    expect(ended?.status).toBe('revoked');
    const told = await toldOf(db(), ben);
    expect(told).toContainEqual({ u: ben, t: 'unread' });
    expect(await toldOf(db(), invitationId)).toEqual([{ noticeOf: invitationId }]);
    await db().execute(
      sql`update room_invitations set status = 'pending' where id = ${invitationId}::uuid`,
    );
    expect(await accept(invitationId, ben)).toEqual({ outcome: 'closed' });
    // A later one looks sent to who runs the group, and reaches nobody.
    await db().execute(sql`delete from room_invitations where id = ${invitationId}::uuid`);
    const asked = await db().transaction((tx) =>
      inviteToGroup(tx, {
        roomId,
        inviterId: ann,
        invitees: [{ userId: ben, silent: false, reaches: true }],
        now: NOW,
      }),
    );
    expect(asked).toMatchObject({ sent: [{ inviteeId: ben }], notify: [] });
  });

  it('and an invitation accepted at the same time end with the person outside', async () => {
    for (let round = 0; round < 6; round += 1) {
      const [ann, ben] = [await user(db()), await user(db())];
      const roomId = await groupOf(ann);
      const invitationId = await invite(roomId, ann, ben);
      await Promise.all([accept(invitationId, ben), put(roomId, ben, BAN)]);
      expect((await memberOf(roomId, ben))?.status).not.toBe('active');
      expect(await seats(db(), roomId)).toBe(1);
    }
  });
});

describe('read-only', () => {
  it('keeps the seat; another end lifts the old one and stands alone', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const until = later(60 * MINUTE_MS);
    expect(await put(roomId, ann, readOnly(until))).toBe('sanctioned');
    expect(await put(roomId, ann, readOnly(until))).toBe('unchanged');
    expect(await put(roomId, ann, readOnly())).toBe('sanctioned');
    await expect(put(roomId, ann, readOnly(NOW))).rejects.toThrow(RangeError);
    expect((await memberOf(roomId, ann))?.status).toBe('active');
    expect(await standing(roomId, ann)).toEqual(['read_only for good']);
    expect(await listSanctions(db(), { roomId, limit: 10 })).toHaveLength(2);
    expect(await listSanctions(db(), { roomId, limit: 1 })).toHaveLength(1);
    // What was lifted before keeps the time at which it was.
    await put(roomId, ann, readOnly(later(90 * MINUTE_MS)), later(MINUTE_MS));
    const ends = (await listSanctions(db(), { roomId, limit: 10 })).map((row) => row.liftedAt);
    expect(ends.sort()).toEqual([NOW.toISOString(), later(MINUTE_MS).toISOString(), null].sort());
  });

  it('refuses a message that was on its way when it was put down', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    let sent: ReturnType<typeof send> | undefined;
    await db().transaction(async (tx) => {
      await putIn(tx, roomId, ann, readOnly());
      sent = send(db(), { roomId, userId: ann });
      await waiting(db());
    });
    expect((await sent)?.outcome).toBe('refused');
  });

  it('is lifted by its kind alone, and once', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    await put(roomId, ann, readOnly());
    await put(roomId, ann, BAN);
    const liftKind = (kind: Sanction['kind']) =>
      db().transaction((tx) =>
        liftSanctionsOfKind(tx, { roomId, userId: ann, kind, adminId: null, now: NOW }),
      );
    expect(await Promise.all([liftKind('read_only'), liftKind('read_only')])).toContain(false);
    expect(await standing(roomId, ann)).toEqual(['ban for good']);
    expect(await liftKind('ban')).toBe(true);
    expect(await standing(roomId, ann)).toEqual([]);
  });

  it('is not lifted while somebody holds the room, who has just read that it stands', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    await put(roomId, ann, readOnly());
    await put(roomId, ann, BAN);
    const rows = await listSanctions(db(), { roomId, limit: 10 });
    const id = rows.find(({ kind }) => kind === 'read_only')?.id ?? '';
    let lifts: Promise<unknown>[] = [];
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      lifts = [
        lift(id),
        db().transaction((other) =>
          liftSanctionsOfKind(other, { roomId, userId: ann, kind: 'ban', adminId: null, now: NOW }),
        ),
      ];
      await waiting(db(), 2);
      expect(await standing(roomId, ann)).toHaveLength(2);
    });
    expect(await Promise.all(lifts)).toEqual([expect.objectContaining({ roomId }), true]);
  });

  it('lifted by many at once is lifted once', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    await put(roomId, ann, readOnly());
    const id = (await listSanctions(db(), { roomId, limit: 1 }))[0]?.id ?? '';
    const answers = await Promise.all(Array.from({ length: 6 }, () => lift(id)));
    expect(answers.filter(({ outcome }) => outcome === 'lifted')).toHaveLength(1);
    expect(answers.filter(({ outcome }) => outcome === 'already_lifted')).toHaveLength(5);
  });
});
