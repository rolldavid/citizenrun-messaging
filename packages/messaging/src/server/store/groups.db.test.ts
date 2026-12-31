import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { GROUPS_PER_PERSON, GROUP_MEMBER_LIMIT } from '../../rooms/constants.ts';
import {
  createGroup,
  endInvitationsBetween,
  groupRooms,
  lockGroup,
  readSentInvitations,
  transferGroup,
} from './groups.ts';
import type { AcceptOutcome } from './groups.ts';
import { releaseMemberships } from './leave.ts';
import { testDatabase } from './testing/database.ts';
import {
  DAY_MS,
  NOW,
  host,
  later,
  limitTo,
  say,
  send,
  seats,
  toldOf,
  user,
  waiting,
} from './testing/world.ts';
import { readInvitationNames, readRoomNames, roomText } from './text.ts';

const db = testDatabase();
const groups = groupRooms(host);

type Member = { user: string; role: string; status: string; ref: string; epoch: number };

async function members(roomId: string): Promise<Map<string, Member>> {
  const rows = await db().execute<Member>(
    sql`select user_id as "user", role, status, ref, epoch from room_members
        where room_id = ${roomId}::uuid`,
    'objects',
  );
  return new Map([...rows].map((row) => [row.user, row]));
}

/** The active members with their roles; there is never more than one owner. */
async function rolesOf(roomId: string): Promise<Record<string, string>> {
  const active = [...(await members(roomId)).values()].filter(({ status }) => status === 'active');
  expect(active.filter(({ role }) => role === 'owner').length).toBeLessThanOrEqual(1);
  expect(await seats(db(), roomId)).toBe(active.length);
  return Object.fromEntries(active.map(({ user: id, role }) => [id, role]));
}

async function invite(
  roomId: string,
  inviterId: string,
  userId: string,
  now = NOW,
): Promise<string> {
  const asked = await db().transaction((tx) =>
    groups.inviteToGroup(tx, {
      roomId,
      inviterId,
      invitees: [{ userId, silent: false, reaches: true }],
      now,
    }),
  );
  if (asked === null || asked === 'full' || asked.sent[0] === undefined) {
    throw new Error('There is no invitation.');
  }
  return asked.sent[0].id;
}

const accept = (invitationId: string, userId: string, joinsOpen = true): Promise<AcceptOutcome> =>
  db().transaction((tx) =>
    groups.acceptInvitation(tx, { invitationId, userId, joinsOpen, now: NOW }),
  );

/** A group of the first of these people with the others in it. */
async function groupOf(ownerId: string, others: readonly string[] = []): Promise<string> {
  const roomId = randomUUID();
  const made = await db().transaction((tx) =>
    createGroup(tx, { roomId, ownerId, name: 'Fixture group', now: NOW }),
  );
  expect(made).toBe('created');
  for (const other of others) {
    expect(await accept(await invite(roomId, ownerId, other), other)).toMatchObject({
      outcome: 'joined',
    });
  }
  return roomId;
}

const refOf = async (roomId: string, userId: string): Promise<string> =>
  (await members(roomId)).get(userId)?.ref ?? '';

const makeAdmin = async (roomId: string, actorId: string, userId: string): Promise<boolean> => {
  const ref = await refOf(roomId, userId);
  return db().transaction((tx) =>
    groups.setGroupRole(tx, { roomId, actorId, ref, role: 'admin', now: NOW }),
  );
};

describe('a group', () => {
  it('is made once for one id, also when it is asked for many times at once', async () => {
    const ann = await user(db());
    const roomId = randomUUID();
    const answers = await Promise.all(
      Array.from({ length: 6 }, () =>
        db().transaction((tx) =>
          createGroup(tx, { roomId, ownerId: ann, name: 'Fixture group', now: NOW }),
        ),
      ),
    );
    expect(answers.filter((answer) => answer === 'created')).toHaveLength(1);
    expect(answers.filter((answer) => answer === 'exists')).toHaveLength(5);
    expect(await rolesOf(roomId)).toEqual({ [ann]: 'owner' });
    expect(await readRoomNames(db(), [roomId])).toEqual(new Map([[roomId, 'Fixture group']]));
  });

  it('is not made for a person who has as many as they may', async () => {
    const ann = await user(db());
    await db().execute(
      sql`with made as (
            insert into rooms (id, kind, name) select gen_random_uuid(), 'group', 'Fixture'
            from generate_series(1, ${GROUPS_PER_PERSON}) returning id)
          insert into room_members (room_id, user_id, entry, role)
          select id, ${ann}::uuid, 'created', 'owner' from made`,
    );
    const input = { roomId: randomUUID(), ownerId: ann, name: 'One more', now: NOW };
    expect(await db().transaction((tx) => createGroup(tx, input))).toBe('chat_limit');
  });

  it('shows a new member nothing that was said before', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    await say(db(), roomId, ann, 'Before');
    await accept(await invite(roomId, ann, ben), ben);
    await say(db(), roomId, ann, 'After');
    const [row] = await db().execute<{ floor: number }>(
      sql`select history_floor::int as floor from room_members
          where room_id = ${roomId}::uuid and user_id = ${ben}::uuid`,
      'objects',
    );
    const reader = { roomId, viewerId: ben, floor: row?.floor ?? 0 };
    const { rows } = await roomText(host).selectRoomPage(db(), reader, { newest: true }, 10);
    expect(rows.map(({ body }) => body)).toEqual(['After']);
  });
});

describe('an invitation', () => {
  it('for the last place lets one of two in', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    const [forBen, forCam] = [await invite(roomId, ann, ben), await invite(roomId, ann, cam)];
    expect(GROUP_MEMBER_LIMIT).toBeGreaterThan(2);
    await limitTo(db(), roomId, 2);
    const { both } = await db().transaction(async (tx) => {
      await lockGroup(tx, roomId);
      const tries = [accept(forBen, ben), accept(forCam, cam)];
      await waiting(db(), 2);
      return { both: tries };
    });
    const answers = await Promise.all(both);
    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(['full', 'joined']);
    expect(Object.keys(await rolesOf(roomId))).toHaveLength(2);
  });

  it('accepted many times at once is one membership', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    const id = await invite(roomId, ann, ben);
    const answers = await Promise.all(Array.from({ length: 6 }, () => accept(id, ben)));
    expect(answers).toEqual(answers.map(() => ({ outcome: 'joined', roomId })));
    expect((await members(roomId)).get(ben)?.epoch).toBe(1);
    expect(await seats(db(), roomId)).toBe(2);
  });

  it('that is taken back while it is accepted lets in or does not, and the seats are right', async () => {
    const ann = await user(db());
    const roomId = await groupOf(ann);
    for (let n = 0; n < 6; n += 1) {
      const ben = await user(db());
      const id = await invite(roomId, ann, ben);
      const [answer] = await Promise.all([
        accept(id, ben),
        db().transaction((tx) =>
          groups.revokeInvitation(tx, { invitationId: id, actorId: ann, now: NOW }),
        ),
      ]);
      expect(['joined', 'closed']).toContain(answer.outcome);
      expect((await rolesOf(roomId))[ben]).toBe(answer.outcome === 'joined' ? 'member' : undefined);
    }
  });

  it('lets nobody in who is blocked at that moment, also while it still waits', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    const id = await invite(roomId, ann, ben);
    const { late } = await db().transaction(async (tx) => {
      await lockGroup(tx, roomId);
      const trying = accept(id, ben);
      await waiting(db());
      await tx.execute(sql`insert into blocks values (${ben}::uuid, ${ann}::uuid)`);
      return { late: trying };
    });
    expect(await late).toEqual({ outcome: 'closed' });
    await db().transaction((tx) => endInvitationsBetween(tx, { a: ann, b: ben }));
    expect(await rolesOf(roomId)).toEqual({ [ann]: 'owner' });
    // Who asked still sees it open, and is not told.
    expect(await readSentInvitations(db(), roomId, NOW)).toHaveLength(1);
  });

  it('of an earlier admin lets nobody in', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann, [ben]);
    expect(await makeAdmin(roomId, ann, ben)).toBe(true);
    const id = await invite(roomId, ben, cam);
    const { late } = await db().transaction(async (tx) => {
      await lockGroup(tx, roomId);
      const trying = accept(id, cam);
      await waiting(db());
      await tx.execute(
        sql`update room_members set role = 'member'
            where room_id = ${roomId}::uuid and user_id = ${ben}::uuid`,
      );
      return { late: trying };
    });
    expect(await late).toEqual({ outcome: 'closed' });
  });

  it('after a decline looks the same to who asked, and reaches nobody for a month', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann);
    const id = await invite(roomId, ann, ben);
    expect(await readInvitationNames(db(), [id])).toEqual(new Map([[id, 'Fixture group']]));
    expect(
      await db().transaction((tx) =>
        groups.declineInvitation(tx, { invitationId: id, userId: ben, now: NOW }),
      ),
    ).toBe(true);
    expect(await readSentInvitations(db(), roomId, NOW)).toMatchObject([{ id }]);
    await db().execute(sql`delete from room_invitations where status = 'pending'`);
    const open = () => groups.countOpenInvitations(db(), { userId: ben, now: NOW, cap: 9 });
    const second = await groupOf(ann);
    await invite(second, ann, ben, later(DAY_MS));
    // One decline is of that group alone.
    expect(await open()).toBe(1);
    expect(await toldOf(db(), ben)).toContainEqual({ t: 'unread', u: ben });
  });
});

describe('who runs a group', () => {
  it('a change holds the room, which a send waits for, and the seats, which an account that ends does', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann, [ben]);
    const ref = await refOf(roomId, ben);
    const { late } = await db().transaction(async (tx) => {
      await lockGroup(tx, roomId);
      const free = await db().execute(
        sql`select 1 from room_seats where room_id = ${roomId}::uuid for no key update skip locked`,
        'objects',
      );
      expect(free).toHaveLength(0);
      expect(await groups.removeGroupMember(tx, { roomId, actorId: ann, ref, now: NOW })).toBe(
        true,
      );
      const sending = send(db(), { roomId, userId: ben });
      await waiting(db());
      return { late: sending };
    });
    expect(await late).toEqual({ outcome: 'not_found' });
    expect(await toldOf(db(), ben)).toContainEqual({ t: 'room_out', u: ben, r: roomId });
  });

  it('two owners never come of a transfer and a removal at one time', async () => {
    for (let n = 0; n < 6; n += 1) {
      const [ann, ben] = [await user(db()), await user(db())];
      const roomId = await groupOf(ann, [ben]);
      const ref = await refOf(roomId, ben);
      const [moved, removed] = await Promise.all([
        db().transaction((tx) => transferGroup(tx, { roomId, actorId: ann, toRef: ref, now: NOW })),
        db().transaction((tx) =>
          groups.removeGroupMember(tx, { roomId, actorId: ann, ref, now: NOW }),
        ),
      ]);
      expect(moved).toBe(!removed);
      const roles = Object.values(await rolesOf(roomId));
      expect(roles.filter((role) => role === 'owner')).toHaveLength(1);
    }
  });

  it('two transfers at one time leave one owner', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann, [ben, cam]);
    const refs = [await refOf(roomId, ben), await refOf(roomId, cam)];
    const answers = await Promise.all(
      refs.map((toRef) =>
        db().transaction((tx) => transferGroup(tx, { roomId, actorId: ann, toRef, now: NOW })),
      ),
    );
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(Object.values(await rolesOf(roomId)).sort()).toEqual(['admin', 'member', 'owner']);
  });

  it('the owner leaves only once somebody else has the group', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const roomId = await groupOf(ann, [ben]);
    const leaveIt = (userId: string) =>
      db().transaction((tx) => groups.leaveGroup(tx, { roomId, userId, epoch: 1, now: NOW }));
    expect(await leaveIt(ann)).toEqual({ outcome: 'owner_must_transfer' });
    const ref = await refOf(roomId, ben);
    await db().transaction((tx) =>
      transferGroup(tx, { roomId, actorId: ann, toRef: ref, now: NOW }),
    );
    expect(await leaveIt(ann)).toEqual({ outcome: 'left', epoch: 1 });
    expect(await rolesOf(roomId)).toEqual({ [ben]: 'owner' });
  });

  it('a group goes on when two who run it end their accounts at the same time', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const roomId = await groupOf(ann, [ben, cam]);
    await makeAdmin(roomId, ann, ben);
    await db().execute(
      sql`update users set status = 'deleting' where id in (${ann}::uuid, ${ben}::uuid)`,
    );
    const end = async (id: string): Promise<void> => {
      while (await db().transaction((tx) => groups.handOnOneGroup(tx, id, NOW)));
      await db().transaction((tx) => releaseMemberships(tx, id, 10));
    };
    await Promise.all([end(ann), end(ben)]);
    expect(await rolesOf(roomId)).toEqual({ [cam]: 'owner' });
  });

  it('goes to the longest admin, else to the longest member, also while suspended', async () => {
    const [ann, ben, cam, dee] = [
      await user(db()),
      await user(db()),
      await user(db()),
      await user(db()),
    ];
    const roomId = await groupOf(ann, [ben, cam, dee]);
    const since = async (id: string, role: string, day: number): Promise<void> => {
      await db().execute(
        sql`update room_members
            set role = ${role}, role_since = ${NOW.toISOString()}::timestamptz + make_interval(days => ${day}),
                joined_at = ${NOW.toISOString()}::timestamptz
            where room_id = ${roomId}::uuid and user_id = ${id}::uuid`,
      );
    };
    // Ben came first, was an admin in between, and is a member again since the third day.
    await since(ben, 'member', 3);
    await since(cam, 'member', 2);
    await since(dee, 'admin', 4);
    await db().execute(sql`update users set status = 'suspended' where id = ${cam}::uuid`);
    const next = async (owner: string): Promise<string | undefined> => {
      await db().transaction((tx) => groups.handOnOneGroup(tx, owner, NOW));
      return Object.entries(await rolesOf(roomId)).find(([, role]) => role === 'owner')?.[0];
    };
    expect(await next(ann)).toBe(dee);
    expect(await next(dee)).toBe(cam);
    expect(await next(cam)).toBe(ben);
  });

  it('that nobody is left in is closed, with the places of its messages', async () => {
    const ann = await user(db());
    const roomId = await groupOf(ann);
    await say(db(), roomId, ann, 'Last words');
    expect(await db().transaction((tx) => groups.handOnOneGroup(tx, ann, NOW))).toBe(true);
    const [row] = await db().execute<{ state: string; head: number }>(
      sql`select state, head_position::int as head from rooms where id = ${roomId}::uuid`,
      'objects',
    );
    expect(row).toEqual({ state: 'archived', head: 1 });
    expect(await rolesOf(roomId)).toEqual({});
  });
});
