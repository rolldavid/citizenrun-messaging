import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { expect } from 'vitest';
import { refusalOf, slowModeEnd } from '../../standing.ts';
import { uuidFloor } from '../../ids.ts';
import { subjectKey } from '../../subject.ts';
import type {
  DiscussionRecord,
  DiscussionSubjectRef,
  RecordRoom,
  RecordStanding,
} from '../../subject.ts';
import type { Db, Tx } from '../database.ts';
import type { Host, ServerNote } from '../host.ts';
import { roomEntry } from '../enter.ts';
import type { EnterInput, EnterResult } from '../enter.ts';
import { roomExit } from '../leave.ts';
import type { LeaveOutcome } from '../leave.ts';
import { roomLive } from '../live.ts';
import { lockRoom, roomWrites } from '../send.ts';
import {
  findSentRoomMessage,
  insertAttachment,
  insertRoomMessage,
  insertWaitingRoomMessage,
} from '../text.ts';

// A small application around the store: people, blocks, records that lead to one another, a switch.

export const NOW = new Date('2027-03-01T12:00:00.000Z');
export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;
export const later = (ms: number): Date => new Date(NOW.getTime() + ms);

const records: Host['records'] = {
  async readDiscussionRecords(db, subjects) {
    const rows = await db.execute<DiscussionRecord & { asked: string }>(
      sql`select a.kind, a.id as asked, coalesce(t.id, a.id) as id, coalesce(t.standing, a.standing) as standing
          from test_records a left join test_records t on t.id = a.leads_to
          where a.id = any(${sql.param(subjects.map(({ id }) => id))}::uuid[])`,
      'objects',
    );
    return new Map(
      [...rows].map(({ asked, ...record }) => [
        subjectKey({ kind: record.kind, id: asked }),
        record,
      ]),
    );
  },
  async readRecordIds(db, wanted) {
    const found = new Map<string, string[]>();
    for (const record of wanted) {
      const rows = await db.execute<{ id: string }>(
        sql`select id from test_records where leads_to = ${record.id}::uuid`,
        'objects',
      );
      found.set(subjectKey(record), [record.id, ...rows.map(({ id }) => id)]);
    }
    return found;
  },
  async readRecordRooms(db, wanted) {
    const found = new Map<string, RecordRoom[]>();
    for (const record of wanted) {
      const rows = await db.execute<RecordRoom>(
        sql`select r.id, r.subject_id as "subjectId", r.state, s.member_limit as "memberLimit",
                   s.active_count as "activeCount"
            from test_records t join rooms r on r.subject_kind = t.kind and r.subject_id = t.id
            join room_seats s on s.room_id = r.id
            where t.id = ${record.id}::uuid or t.leads_to = ${record.id}::uuid
            order by (t.id = ${record.id}::uuid) desc, r.created_at, r.id`,
        'objects',
      );
      found.set(subjectKey(record), [...rows]);
    }
    return found;
  },
  standingPerson: (id) =>
    sql`(select coalesce(sp.leads_to, sp.id) from test_records sp where sp.id = ${id})`,
};

/** SQL: a report or a court needs one of these. */
const kept = (what: 'report' | 'hold', targets: SQL, now?: Date): SQL =>
  sql`exists (select 1 from test_keeps k
              where k.what = ${what} and k.target_id in (${targets})
                and (k.until is null or k.until > ${(now ?? NOW).toISOString()}::timestamptz))`;

const keeps: Host['keeps'] = {
  reportOnMessage: (m, now) => kept('report', sql`${m}.id`, now),
  holdOnMessage: (m) => kept('hold', sql`${m}.id, ${m}.room_id`),
  reportOnRoom: (r, now) => kept('report', sql`${r}.id`, now),
  holdOnRoom: (r) => kept('hold', sql`${r}.id`),
  reportOnDirect: (m) =>
    kept('report', sql`select o.id from messages o where o.conversation_id = ${m}.conversation_id`),
  holdOnDirect: (m) => kept('hold', sql`${m}.id`),
};

/** Lets a report or a court need a message or a room. */
export async function keep(
  db: Db | Tx,
  what: 'report' | 'hold',
  targetId: string,
  until: Date | null = null,
): Promise<void> {
  await db.execute(
    sql`insert into test_keeps (what, target_id, until)
        values (${what}, ${targetId}::uuid, ${until?.toISOString() ?? null}::timestamptz)`,
  );
}

export async function decide(db: Db, targetId: string): Promise<void> {
  await db.execute(sql`delete from test_keeps where target_id = ${targetId}::uuid`);
}

async function tell(tx: Tx, note: object): Promise<void> {
  await tx.execute(sql`insert into test_told (note) values (${JSON.stringify(note)}::jsonb)`);
}

let ids = 0;

/** A version 7 uuid later than every one made before it here. */
export function newId(): string {
  ids += 1;
  const count = (ids % 0x1000).toString(16).padStart(3, '0');
  return `${uuidFloor(new Date(Date.now() + ids)).slice(0, 15)}${count}${randomUUID().slice(18)}`;
}

export const host: Host = {
  records,
  keeps,
  newId,
  visibleTo: (viewerId, authorId) =>
    viewerId === null
      ? sql`(true)`
      : sql`(not exists (select 1 from blocks b
               where (b.blocker_id = ${viewerId}::uuid and b.blocked_id = ${authorId})
                  or (b.blocker_id = ${authorId} and b.blocked_id = ${viewerId}::uuid)))`,
  followsUser: (followerId, userId) =>
    sql`exists (select 1 from follows f
                where f.follower_id = ${followerId} and f.target_type = 'user' and f.target_id = ${userId})`,
  awaitsReply: () => Promise.resolve(false),
  sendsOpen: sql`coalesce((select t.enabled from test_switches t where t.key = 'sends'), true)`,
  mayFillNow: (_tx, { userIds }) => Promise.resolve(userIds),
  emit: tell,
  dropFlags: (tx, messageIds) => tell(tx, { flagsGoneOf: messageIds }),
  settleFlags: (tx, { messageId, adminId }) => tell(tx, { flagsOf: messageId, adminId }),
  notify: (notice, { tx, throttle }) =>
    tx === undefined ? Promise.resolve() : tell(tx, { notice, every: throttle?.seconds ?? null }),
  flagMessage: (tx, { messageId, source, label }) =>
    tell(tx, { flagsOf: messageId, source, label }),
  settleReplies: (db, roomId, readers) =>
    db.transaction(async (tx) => {
      for (const [userId, { position }] of readers) {
        await tell(tx, { repliesOf: userId, roomId, position });
      }
    }),
  settleNewChat: (tx, input) => tell(tx, { began: input.conversationId, to: input.userId }),
  settleInvitation: (tx, input) => tell(tx, { noticeOf: input.invitationId }),
};

/** What was told of one room, person or message, in the order in which it was committed. */
export async function toldOf(db: Db, id: string): Promise<(ServerNote | object)[]> {
  const rows = await db.execute<{ note: ServerNote }>(
    sql`select note from test_told
        where note::text like ${`%${id}%`}
        order by place`,
    'objects',
  );
  return rows.map(({ note }) => note);
}

export async function user(db: Db): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into users (id) values (${id}::uuid)`);
  return id;
}

export async function record(
  db: Db,
  kind: DiscussionSubjectRef['kind'] = 'office',
  standing: RecordStanding = 'current',
): Promise<DiscussionSubjectRef> {
  const id = randomUUID();
  await db.execute(
    sql`insert into test_records (id, kind, standing) values (${id}::uuid, ${kind}, ${standing})`,
  );
  return { kind, id };
}

/** Joins one record to another one, or parts it again. */
export async function lead(db: Db, from: string, to: string | null): Promise<void> {
  await db.execute(sql`update test_records set leads_to = ${to}::uuid where id = ${from}::uuid`);
}

export async function enter(
  db: Db,
  subject: DiscussionSubjectRef,
  userId: string,
  input: Partial<EnterInput> = {},
): Promise<EnterResult> {
  const results = await db.transaction((tx) =>
    roomEntry(host).enterDiscussion(tx, {
      subject,
      userIds: [userId],
      source: 'discuss',
      joinsOpen: true,
      now: NOW,
      ...input,
    }),
  );
  const result = results?.get(userId);
  if (result === undefined) {
    throw new Error('The join gave no result.');
  }
  return result;
}

/** A discussion with these people in it, in that order. */
export async function discussionOf(
  db: Db,
  members: readonly string[],
): Promise<{ roomId: string; subject: DiscussionSubjectRef }> {
  const subject = await record(db);
  let roomId = '';
  for (const member of members) {
    roomId = (await enter(db, subject, member)).roomId ?? '';
  }
  return { roomId, subject };
}

export function leave(
  db: Db,
  roomId: string,
  userId: string,
  epoch: number,
): Promise<LeaveOutcome> {
  return db.transaction((tx) =>
    roomExit(host).leaveDiscussion(tx, { roomId, userId, epoch, now: NOW }),
  );
}

/** The taken seats of a room, which are always as many as its active members. */
export async function seats(db: Db, roomId: string): Promise<number> {
  const [row] = await db.execute<{ taken: number; members: number }>(
    sql`select s.active_count as taken,
               (select count(*)::int from room_members m
                where m.room_id = s.room_id and m.status = 'active') as members
        from room_seats s where s.room_id = ${roomId}::uuid`,
    'objects',
  );
  expect(row?.taken).toBe(row?.members);
  return row?.taken ?? -1;
}

export async function limitTo(db: Db, roomId: string, memberLimit: number): Promise<void> {
  await db.execute(
    sql`update room_seats set member_limit = ${memberLimit} where room_id = ${roomId}::uuid`,
  );
}

/** Resolves once `count` statements of this database wait for a lock another one holds. */
export async function waiting(db: Db, count = 1): Promise<void> {
  await expect
    .poll(async () => {
      const [row] = await db.execute<{ waiters: number }>(
        sql`select count(*)::int as waiters from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        'objects',
      );
      return row?.waiters;
    })
    .toBe(count);
}

export type Sent =
  | { outcome: 'sent' | 'same' | 'conflict'; id: string }
  | { outcome: 'not_found' | 'membership_changed' | 'slow_mode' }
  | { outcome: 'refused'; reason: string };

/** Sends as a server does: the room is held, then everything that may refuse is looked at again. */
export async function send(
  db: Db,
  input: { roomId: string; userId: string; body?: string; sendKey?: string; now?: Date },
): Promise<Sent> {
  const { roomId, userId, body = 'Words', sendKey = randomUUID(), now = NOW } = input;
  const content = { roomId, senderId: userId, sendKey, body, replyToId: null, shared: null };
  return db.transaction(async (tx): Promise<Sent> => {
    await lockRoom(tx, roomId);
    const twin = await findSentRoomMessage(tx, { ...content, uploadId: null });
    if (twin !== null) {
      return { outcome: twin.same ? 'same' : 'conflict', id: twin.id };
    }
    const facts = await roomWrites(host).readWriteFacts(tx, { roomId, userId, now });
    if (facts === null) {
      return { outcome: 'not_found' };
    }
    const [behind] = await tx.execute<{ standing: RecordStanding }>(
      sql`select t.standing from rooms r join test_records t on t.id = r.subject_id
          where r.id = ${roomId}::uuid`,
      'objects',
    );
    const refusal = refusalOf(facts, { record: behind ?? null, movedTo: null });
    if (refusal !== null) {
      return { outcome: 'refused', reason: refusal.reason };
    }
    if (slowModeEnd(facts, now) !== null) {
      return { outcome: 'slow_mode' };
    }
    const id = newId();
    await insertRoomMessage(tx, { ...content, id, epoch: facts.epoch, status: 'sent', now });
    await roomLive(host).emitRoomChange(tx, roomId);
    return { outcome: 'sent', id };
  });
}

/** Sends what nothing refuses, and gives its id. */
export async function say(db: Db, roomId: string, userId: string, body: string): Promise<string> {
  const sent = await send(db, { roomId, userId, body });
  if (sent.outcome !== 'sent') {
    throw new Error(`The message was not sent: ${sent.outcome}`);
  }
  return sent.id;
}

/** A file of a person that waits in the store, as a server notes it before it gives out a ticket. */
export async function upload(db: Db, userId: string): Promise<{ id: string; key: string }> {
  const file = { id: newId(), key: `incoming/${randomUUID()}` };
  await db.execute(
    sql`insert into uploads (id, user_id, key, kind, content_type)
        values (${file.id}::uuid, ${userId}::uuid, ${file.key}, 'file', 'application/pdf')`,
  );
  return file;
}

export type Attached = { id: string; upload: { id: string; key: string }; keys: string[] };

/** Gives a stored message a file that waits to be looked at. */
export async function attach(
  db: Db,
  userId: string,
  message: { roomMessageId: string } | { messageId: string },
): Promise<Attached> {
  const file = await upload(db, userId);
  const id = newId();
  const keys = { object: `chats/${randomUUID()}`, thumb: `chats/${randomUUID()}`, poster: null };
  await db.transaction((tx) =>
    insertAttachment(tx, {
      id,
      message,
      uploadId: file.id,
      kind: 'file',
      keys,
      name: 'Notes.pdf',
      contentType: 'application/pdf',
      sizeBytes: 40,
      now: NOW,
    }),
  );
  return { id, upload: file, keys: [keys.object, keys.thumb] };
}

/** A message that waits until its file has been looked at. */
export async function sayWaiting(
  db: Db,
  input: { roomId: string; userId: string; now?: Date },
): Promise<{ messageId: string } & Attached> {
  const { roomId, userId, now = NOW } = input;
  const messageId = newId();
  await db.transaction(async (tx) => {
    const facts = await roomWrites(host).readWriteFacts(tx, { roomId, userId, now });
    await insertWaitingRoomMessage(tx, {
      id: messageId,
      roomId,
      senderId: userId,
      epoch: facts?.epoch ?? 0,
      sendKey: randomUUID(),
      body: null,
      replyToId: null,
      shared: null,
      now,
    });
  });
  return { messageId, ...(await attach(db, userId, { roomMessageId: messageId })) };
}

export type Pair = { ann: string; ben: string; conversationId: string };

/** Two people and their conversation, which the first one asked for. */
export async function pairOf(
  db: Db,
  status: 'request' | 'active' | 'declined' = 'active',
): Promise<Pair> {
  const [ann, ben, id] = [await user(db), await user(db), newId()];
  await db.execute(
    sql`insert into conversations (id, user_a, user_b, status, requested_by)
        values (${id}::uuid, least(${ann}::uuid, ${ben}::uuid), greatest(${ann}::uuid, ${ben}::uuid),
                ${status}, ${ann}::uuid)`,
  );
  await db.execute(
    sql`insert into conversation_members (conversation_id, user_id)
        values (${id}::uuid, ${ann}::uuid), (${id}::uuid, ${ben}::uuid)`,
  );
  return { ann, ben, conversationId: id };
}

/** Stores a message between two people as it stands after a while, `at` a time and with any state. */
export async function writeDirect(
  db: Db,
  conversationId: string,
  senderId: string,
  message: {
    body?: string | null;
    status?: 'processing' | 'sent' | 'hidden' | 'blocked';
    mediaKey?: string | null;
    uploadId?: string | null;
    sharedUser?: string | null;
    at?: Date;
    removedAt?: Date | null;
  } = {},
): Promise<string> {
  const { body = 'Words', status = 'sent', at = NOW } = message;
  const sharedUser = message.sharedUser ?? null;
  const id = newId();
  await db.execute(
    sql`insert into messages (id, conversation_id, sender_id, body, status, media_key, upload_id,
                              shared_type, shared_id, created_at, deleted_at)
        values (${id}::uuid, ${conversationId}::uuid, ${senderId}::uuid, ${body}::text, ${status},
                ${message.mediaKey ?? null}::text, ${message.uploadId ?? null}::uuid,
                ${sharedUser === null ? null : 'user'}::text, ${sharedUser}::uuid,
                ${at.toISOString()}::timestamptz,
                ${message.removedAt?.toISOString() ?? null}::timestamptz)`,
  );
  return id;
}
