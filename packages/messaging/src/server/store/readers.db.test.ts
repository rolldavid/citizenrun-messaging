import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { readRoomAtDoor, readRoomForMember } from './door.ts';
import { createGroup } from './groups.ts';
import { heldMessages } from './held.ts';
import { roomInbox } from './inbox.ts';
import type { InboxRoom } from './inbox.ts';
import { roomNotices } from './notices.ts';
import { readRoomReaders, roomReaders } from './readers.ts';
import type { ReadMark } from './readers.ts';
import { lockRoom, roomWrites } from './send.ts';
import { insertRoomMessage, roomText } from './text.ts';
import { testDatabase } from './testing/database.ts';
import {
  NOW,
  discussionOf,
  host,
  lead,
  leave,
  record,
  say,
  toldOf,
  user,
  waiting,
} from './testing/world.ts';

const db = testDatabase();
const { readersOfRecord, moveReadMarks } = roomReaders(host);
const { readInboxRooms } = roomInbox(host);
const { holdReportedRoomMessage } = heldMessages(host);
const { takeAwayRoomMessage } = roomWrites(host);
const { tellMessage } = roomNotices(host);

const users = (count: number): Promise<string[]> =>
  Promise.all(Array.from({ length: count }, () => user(db())));

async function block(blocker: string, blocked: string): Promise<void> {
  await db().execute(
    sql`insert into blocks (blocker_id, blocked_id) values (${blocker}::uuid, ${blocked}::uuid)`,
  );
}

async function readersIn(roomId: string, userIds: readonly string[]): Promise<string[]> {
  const room = await readRoomReaders(db(), roomId, userIds);
  return room === null ? [] : [...(await readersOfRecord(db(), room, NOW)).keys()];
}

async function inboxOf(
  viewerId: string,
  kind: 'group' | 'discussion' | null = null,
): Promise<InboxRoom[]> {
  return readInboxRooms(db(), { viewerId, kind, now: NOW });
}

const move = async (roomId: string, marks: ReadMark[]) =>
  Object.fromEntries(await moveReadMarks(db(), roomId, marks));

describe('the readers of a room', () => {
  it('are its active members among those who ask, each with their own floor', async () => {
    const [ann, ben, cam, stranger] = (await users(4)) as [string, string, string, string];
    const { roomId } = await discussionOf(db(), [ann, ben, cam]);
    await db().execute(
      sql`update room_members set history_floor = 5 where room_id = ${roomId}::uuid and user_id = ${ben}::uuid`,
    );
    await leave(db(), roomId, cam, 1);
    const room = await readRoomReaders(db(), roomId, [ann, ben, cam, stranger]);
    expect([...(room?.readers ?? [])].sort()).toEqual(
      [
        [ann, expect.objectContaining({ role: 'member', epoch: 1, floor: 0 })],
        [ben, expect.objectContaining({ role: 'member', epoch: 1, floor: 5 })],
      ].sort(),
    );
    expect((await readRoomReaders(db(), roomId, [stranger]))?.readers.size).toBe(0);
    expect(await readRoomReaders(db(), randomUUID(), [ann])).toBeNull();
  });

  it('who left while the room was read are no readers when they are asked for again', async () => {
    const [stays, leaves] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [stays, leaves]);
    expect((await readersIn(roomId, [stays, leaves])).sort()).toEqual([stays, leaves].sort());
    await leave(db(), roomId, leaves, 1);
    expect(await readersIn(roomId, [stays, leaves])).toEqual([stays]);
  });

  it('are nobody once the record behind it is gone', async () => {
    const ann = await user(db());
    const { roomId, subject } = await discussionOf(db(), [ann]);
    const next = await record(db());
    await lead(db(), subject.id, next.id);
    expect(await readersIn(roomId, [ann])).toEqual([ann]);
    await db().execute(sql`update test_records set standing = 'gone' where id = ${next.id}::uuid`);
    expect(await readersIn(roomId, [ann])).toEqual([]);
    expect(await inboxOf(ann)).toEqual([]);
  });
});

describe('the read marks of many', () => {
  it('are moved together, each their own, none back and none past the newest', async () => {
    const [ann, ben, cam, dan] = (await users(4)) as [string, string, string, string];
    const { roomId } = await discussionOf(db(), [ann, ben, cam]);
    await say(db(), roomId, ann, 'One');
    await say(db(), roomId, ann, 'Two');
    expect(
      await move(roomId, [
        { userId: ann, epoch: 1, position: 1 },
        { userId: ben, epoch: 1, position: 1 },
        { userId: ben, epoch: 1, position: 2 },
        { userId: ben, epoch: 9, position: 2 },
        { userId: cam, epoch: 1, position: 1 },
        { userId: dan, epoch: 1, position: 1 },
      ]),
    ).toEqual({
      [ann]: { epoch: 1, position: 2 },
      [ben]: { epoch: 1, position: 2 },
      [cam]: { epoch: 1, position: 1 },
    });
    expect(await move(roomId, [{ userId: cam, epoch: 1, position: 99 }])).toEqual({
      [cam]: { epoch: 1, position: 2 },
    });
    expect(await move(roomId, [{ userId: cam, epoch: 2, position: 1 }])).toEqual({});
    expect(await toldOf(db(), cam)).toEqual([
      { repliesOf: cam, roomId, position: 1 },
      { repliesOf: cam, roomId, position: 2 },
    ]);
  });

  it('are held in one order, so two who move them never wait for each other', async () => {
    const members = (await users(16)).sort();
    const [first = '', ...others] = members;
    const { roomId } = await discussionOf(db(), members.toReversed());
    await say(db(), roomId, first, 'One');
    let moving: ReturnType<typeof move> | undefined;
    await db().transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from room_members where room_id = ${roomId}::uuid and user_id = ${first}::uuid
            for no key update`,
      );
      moving = db().transaction(async (own) => {
        // Read as they lie in the table, last one first, they are in order only if the statement says so.
        await own.execute(sql`set local enable_indexscan = off`);
        await own.execute(sql`set local enable_bitmapscan = off`);
        const marks = members.map((userId) => ({ userId, epoch: 1, position: 1 }));
        return Object.fromEntries(await moveReadMarks(own, roomId, marks));
      });
      await waiting(db());
      // It waits for the first one and holds none of the others yet.
      const free = await tx.execute<never>(
        sql`select 1 from room_members where room_id = ${roomId}::uuid and user_id <> ${first}::uuid
            for no key update skip locked`,
      );
      expect(free.rowCount).toBe(others.length);
    });
    expect(Object.keys((await moving) ?? {}).sort()).toEqual(members);
  });

  it('a Leave that comes first is not undone, and its mark stays', async () => {
    const [ann, ben] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await say(db(), roomId, ann, 'One');
    let moving: ReturnType<typeof move> | undefined;
    await db().transaction(async (tx) => {
      await tx.execute(
        sql`update room_members set status = 'left', ended_at = now()
            where room_id = ${roomId}::uuid and user_id = ${ben}::uuid`,
      );
      moving = move(roomId, [{ userId: ben, epoch: 1, position: 1 }]);
      await waiting(db());
    });
    expect(await moving).toEqual({});
  });
});

describe('the list of one person', () => {
  it('shows what is new to them, and nothing new after their own words', async () => {
    const [ann, ben] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    expect(await inboxOf(ann)).toMatchObject([
      { id: roomId, unread: false, lastMessageId: null, addedByFollow: false },
    ]);
    const first = await say(db(), roomId, ann, 'One');
    expect(await inboxOf(ann)).toMatchObject([{ unread: false, lastMessageId: first }]);
    await db().execute(
      sql`update room_members set last_read_position = 0 where room_id = ${roomId}::uuid`,
    );
    expect(await inboxOf(ann)).toMatchObject([{ unread: false, lastMessageId: first }]);
    expect(await inboxOf(ben)).toMatchObject([{ unread: true, lastMessageId: first }]);
    await move(roomId, [{ userId: ben, epoch: 1, position: 1 }]);
    expect(await inboxOf(ben)).toMatchObject([{ unread: false, lastMessageId: first }]);
    expect(await inboxOf(ben, 'group')).toEqual([]);
    await leave(db(), roomId, ben, 1);
    expect(await inboxOf(ben)).toEqual([]);
  });

  it('looks past the words of who is blocked or suspended, and of nobody else', async () => {
    const [ann, ben, cam, reader] = (await users(4)) as [string, string, string, string];
    const { roomId } = await discussionOf(db(), [ann, ben, cam, reader]);
    const seen = await say(db(), roomId, ann, 'Seen');
    const other = await say(db(), roomId, ben, 'Of somebody blocked');
    await block(ben, reader);
    expect(await inboxOf(reader)).toMatchObject([{ lastMessageId: seen, unread: true }]);
    expect(await inboxOf(ann)).toMatchObject([{ lastMessageId: other, unread: true }]);
    await move(roomId, [{ userId: reader, epoch: 1, position: 1 }]);
    await say(db(), roomId, cam, 'Of somebody suspended');
    await db().execute(sql`update users set status = 'suspended' where id = ${cam}::uuid`);
    expect(await inboxOf(reader)).toMatchObject([{ lastMessageId: seen, unread: false }]);
  });

  it('never shows what is below the floor, nor a hidden room', async () => {
    const [ann, ben, late] = (await users(3)) as [string, string, string];
    const { roomId } = await discussionOf(db(), [ann, ben, late]);
    await say(db(), roomId, ann, 'Before');
    await db().execute(
      sql`update room_members set history_floor = 1 where room_id = ${roomId}::uuid and user_id = ${late}::uuid`,
    );
    expect(await inboxOf(late)).toMatchObject([{ lastMessageId: null, unread: false, floor: 1 }]);
    await say(db(), roomId, ben, 'After, of somebody blocked');
    await block(late, ben);
    expect(await inboxOf(late)).toMatchObject([{ lastMessageId: null, unread: false, floor: 1 }]);
    await db().execute(sql`update rooms set state = 'hidden' where id = ${roomId}::uuid`);
    expect(await inboxOf(ann)).toEqual([]);
  });
});

describe('one room', () => {
  it('tells a member their marks, and everybody else what a door may', async () => {
    const [ann, ben, stranger] = (await users(3)) as [string, string, string];
    const { roomId, subject } = await discussionOf(db(), [ann, ben]);
    await say(db(), roomId, ann, 'One');
    expect(await readRoomForMember(db(), roomId, ben)).toEqual({
      muted: false,
      lastReadPosition: 0,
      latestPosition: 1,
    });
    expect(await readRoomForMember(db(), roomId, stranger)).toBeNull();
    await leave(db(), roomId, ben, 1);
    expect(await readRoomForMember(db(), roomId, ben)).toBeNull();
    const door = { id: roomId, kind: 'discussion', state: 'open', subject };
    expect(await readRoomAtDoor(db(), roomId, ben)).toMatchObject({
      ...door,
      member: { status: 'left', epoch: 1 },
    });
    expect(await readRoomAtDoor(db(), roomId, null)).toEqual({ ...door, member: null });
    expect(await readRoomAtDoor(db(), randomUUID(), ann)).toBeNull();
  });
});

describe('a reported message', () => {
  const report = (messageId: string, roomId: string) =>
    db().transaction((tx) =>
      holdReportedRoomMessage(tx, { messageId, roomId, reason: 'spam', now: NOW }),
    );

  it('is seen by nobody but its author, and is held once', async () => {
    const [ann, ben] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const first = await say(db(), roomId, ann, 'One');
    const second = await say(db(), roomId, ann, 'Two');
    const both = await Promise.all([report(second, roomId), report(second, roomId)]);
    expect(both.sort()).toEqual([false, true]);
    expect(await toldOf(db(), second)).toEqual([
      { flagsOf: second, source: 'reports', label: 'spam' },
    ]);
    const { selectRoomMessage } = roomText(host);
    const seenBy = async (viewerId: string) =>
      (await selectRoomMessage(db(), { roomId, viewerId, floor: 0 }, second)) !== null;
    expect(await seenBy(ben)).toBe(false);
    expect(await seenBy(ann)).toBe(true);
    expect(await inboxOf(ben)).toMatchObject([{ lastMessageId: first }]);
  });

  it('is held during a send: the room names the newest one that is left', async () => {
    const [ann, ben] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await say(db(), roomId, ann, 'One');
    const second = await say(db(), roomId, ann, 'Two');
    const third = randomUUID();
    let reported: Promise<boolean> | undefined;
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      reported = report(second, roomId);
      await waiting(db());
      await insertRoomMessage(tx, {
        id: third,
        roomId,
        senderId: ann,
        epoch: 1,
        sendKey: randomUUID(),
        body: 'Three',
        replyToId: null,
        shared: null,
        status: 'sent',
        now: NOW,
      });
    });
    expect(await reported).toBe(true);
    expect(await inboxOf(ben)).toMatchObject([{ lastMessageId: third }]);
    // It changed after the third was sent, so whoever read that far still hears of it.
    const [row] = await db().execute<{ held: string; sent: string; room: string }>(
      sql`select (select revision from room_messages where id = ${second}::uuid) as held,
                 (select revision from room_messages where id = ${third}::uuid) as sent,
                 (select revision from rooms where id = ${roomId}::uuid) as room`,
      'objects',
    );
    expect(Number(row?.held)).toBe(Number(row?.sent) + 1);
    expect(row?.room).toBe(row?.held);
  });

  it('that is taken away meanwhile is not held any more', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'One');
    let reported: Promise<boolean> | undefined;
    await db().transaction(async (tx) => {
      await takeAwayRoomMessage(tx, {
        messageId: id,
        roomId,
        by: 'author',
        adminId: null,
        now: NOW,
      });
      reported = report(id, roomId);
      await waiting(db());
    });
    expect(await reported).toBe(false);
  });
});

describe('what the notifications are told', () => {
  it('is that somebody was answered: another active member who has not muted the room', async () => {
    const [ann, ben] = (await users(2)) as [string, string];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const original = await say(db(), roomId, ann, 'A question');
    const answer = async (from: string): Promise<object[]> => {
      const messageId = await say(db(), roomId, from, 'An answer');
      await db().execute(
        sql`update room_messages set reply_to_id = ${original}::uuid where id = ${messageId}::uuid`,
      );
      await db().transaction((tx) =>
        tellMessage(tx, { roomId, messageId, kind: 'discussion', isReply: true }),
      );
      return toldOf(db(), messageId);
    };
    expect(await answer(ben)).toMatchObject([{ notice: { event: 'room_reply' } }]);
    expect(await answer(ann)).toEqual([]);
    await db().execute(
      sql`update room_members set muted = true where room_id = ${roomId}::uuid and user_id = ${ann}::uuid`,
    );
    expect(await answer(ben)).toEqual([]);
    await db().execute(
      sql`update room_members set muted = false where room_id = ${roomId}::uuid and user_id = ${ann}::uuid`,
    );
    await leave(db(), roomId, ann, 1);
    expect(await answer(ben)).toEqual([]);
  });

  it('is in a group that something goes on in it, once in ten minutes', async () => {
    const ann = await user(db());
    const roomId = randomUUID();
    await db().transaction((tx) =>
      createGroup(tx, { roomId, ownerId: ann, name: 'Fixture group', now: NOW }),
    );
    const messageId = await say(db(), roomId, ann, 'Hello');
    await db().transaction((tx) =>
      tellMessage(tx, { roomId, messageId, kind: 'group', isReply: false }),
    );
    expect(await toldOf(db(), roomId)).toContainEqual({
      notice: { event: 'group_active', roomId },
      every: 600,
    });
  });
});
