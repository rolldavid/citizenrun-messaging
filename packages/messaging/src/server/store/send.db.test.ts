import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Tx } from './database.ts';
import { roomExit } from './leave.ts';
import { lockRoom, roomWrites } from './send.ts';
import { testDatabase } from './testing/database.ts';
import {
  NOW,
  discussionOf,
  enter,
  host,
  later,
  leave,
  say,
  send,
  toldOf,
  user,
  waiting,
} from './testing/world.ts';
import type { Sent } from './testing/world.ts';
import {
  RoomMemberChangedError,
  blockRoomMessage,
  insertRoomMessage,
  insertWaitingRoomMessage,
  placeRoomMessage,
  readRoomLog,
  roomText,
} from './text.ts';

const db = testDatabase();
const { takeAwayRoomMessage, readWriteFacts } = roomWrites(host);
const { selectRoomPage, selectRoomExcerpts } = roomText(host);

type Room = { head: number; revision: number; last: string | null };

async function roomRow(roomId: string): Promise<Room | undefined> {
  const [row] = await db().execute<Room>(
    sql`select head_position::int as head, revision::int as revision, last_message_id as last
        from rooms where id = ${roomId}::uuid`,
    'objects',
  );
  return row;
}

async function placesOf(roomId: string): Promise<(number | null)[]> {
  const rows = await db().execute<{ position: number | null }>(
    sql`select position::int as position from room_messages
        where room_id = ${roomId}::uuid order by position`,
    'objects',
  );
  return rows.map(({ position }) => position);
}

const page = async (roomId: string, viewerId: string, floor = 0) =>
  (await selectRoomPage(db(), { roomId, viewerId, floor }, { newest: true }, 50)).rows;

const takeAway = (roomId: string, messageId: string, by: 'author' | 'group_admin' | 'platform') =>
  db().transaction((tx) => takeAwayRoomMessage(tx, { roomId, messageId, by, now: NOW }));

describe('sending into a room', () => {
  it('gives many at once their own place each, without a hole', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const answers = await Promise.all(
      Array.from({ length: 24 }, (_, n) =>
        send(db(), { roomId, userId: n % 2 === 0 ? ann : ben, body: `Message ${String(n)}` }),
      ),
    );
    expect(answers.every(({ outcome }) => outcome === 'sent')).toBe(true);
    const all = await page(roomId, ann);
    expect(all.map(({ position }) => position)).toEqual(all.map((_, n) => n + 1));
    expect(all).toHaveLength(24);
    expect(await roomRow(roomId)).toEqual({ head: 24, revision: 24, last: all.at(-1)?.id });
  });

  it('the same key at the same time is one message, and other words with it are told apart', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const same = { roomId, userId: ann, body: 'Once', sendKey: randomUUID() };
    const answers = await Promise.all(Array.from({ length: 8 }, () => send(db(), same)));
    const ids = new Set(answers.map((answer) => ('id' in answer ? answer.id : null)));
    expect(ids.size).toBe(1);
    expect(answers.filter(({ outcome }) => outcome === 'sent')).toHaveLength(1);
    expect(await placesOf(roomId)).toEqual([1]);
    expect((await send(db(), { ...same, body: 'Twice' })).outcome).toBe('conflict');
  });

  it('that fails after it had its place leaves no hole', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    await say(db(), roomId, ann, 'One');
    await expect(
      db().transaction(async (tx) => {
        await lockRoom(tx, roomId);
        await insertRoomMessage(tx, message(roomId, ann));
        throw new Error('fixture failure');
      }),
    ).rejects.toThrow('fixture failure');
    await say(db(), roomId, ann, 'Two');
    expect(await placesOf(roomId)).toEqual([1, 2]);
  });

  it('moves the read mark of its author and of nobody else', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await say(db(), roomId, ann, 'Hello');
    const rows = await db().execute<{ user: string; read: number }>(
      sql`select user_id as "user", last_read_position::int as read from room_members
          where room_id = ${roomId}::uuid`,
      'objects',
    );
    expect(new Map([...rows].map(({ user: id, read }) => [id, read]))).toEqual(
      new Map([
        [ann, 1],
        [ben, 0],
      ]),
    );
  });

  it('keeps the pause between two messages of a person, also when both come at once', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await db().execute(sql`update rooms set slow_mode_seconds = 60 where id = ${roomId}::uuid`);
    const both = await Promise.all([
      send(db(), { roomId, userId: ann, body: 'One' }),
      send(db(), { roomId, userId: ann, body: 'Two' }),
      send(db(), { roomId, userId: ben, body: 'Three' }),
    ]);
    expect(both.map(({ outcome }) => outcome).sort()).toEqual(['sent', 'sent', 'slow_mode']);
    expect((await send(db(), { roomId, userId: ann, now: later(60_000) })).outcome).toBe('sent');
  });
});

const message = (roomId: string, senderId: string, epoch = 1) => ({
  id: randomUUID(),
  roomId,
  senderId,
  epoch,
  sendKey: randomUUID(),
  body: 'Words',
  replyToId: null,
  shared: null,
  status: 'sent' as const,
  now: NOW,
});

describe('a send that waits for the room', () => {
  /** Sends while `change` holds the room, and answers once that has been committed. */
  async function sendBehind(
    roomId: string,
    userId: string,
    change: (tx: Tx) => Promise<unknown>,
  ): Promise<Sent> {
    const { sent } = await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      const sending = send(db(), { roomId, userId, body: 'Too late' });
      await waiting(db());
      await change(tx);
      return { sent: sending };
    });
    const answer = await sent;
    expect(await placesOf(roomId)).toEqual([]);
    expect(await roomRow(roomId)).toMatchObject({ head: 0, last: null });
    return answer;
  }

  it('is judged by the membership it finds then', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben, cam]);
    expect(
      await sendBehind(roomId, ben, (tx) =>
        tx.execute(
          sql`update room_members set status = 'removed', ended_at = now()
              where room_id = ${roomId}::uuid and user_id = ${ben}::uuid`,
        ),
      ),
    ).toEqual({ outcome: 'not_found' });
    expect(
      await sendBehind(roomId, ann, (tx) =>
        tx.execute(
          sql`insert into room_sanctions (id, room_id, user_id, kind, reason)
              values (${randomUUID()}::uuid, ${roomId}::uuid, ${ann}::uuid, 'read_only', 'abuse')`,
        ),
      ),
    ).toEqual({ outcome: 'refused', reason: 'restricted' });
    expect(
      await sendBehind(roomId, cam, (tx) =>
        roomExit(host).leaveDiscussion(tx, { roomId, userId: cam, epoch: 1, now: NOW }),
      ),
    ).toEqual({ outcome: 'not_found' });
  });

  it('is refused when the room or sending at all was closed meanwhile', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    for (const [state, reason] of [
      ['read_only', 'read_only'],
      ['archived', 'archived'],
    ] as const) {
      expect(
        await sendBehind(roomId, ann, (tx) =>
          tx.execute(sql`update rooms set state = ${state} where id = ${roomId}::uuid`),
        ),
      ).toEqual({ outcome: 'refused', reason });
      await db().execute(sql`update rooms set state = 'open' where id = ${roomId}::uuid`);
    }
    expect(
      await sendBehind(roomId, ann, (tx) =>
        tx.execute(sql`insert into test_switches values ('sends', false)`),
      ),
    ).toEqual({ outcome: 'refused', reason: 'paused' });
    await db().execute(sql`delete from test_switches`);
  });

  it('is refused when the record has ended meanwhile', async () => {
    const ann = await user(db());
    const { roomId, subject } = await discussionOf(db(), [ann]);
    expect(
      await sendBehind(roomId, ann, (tx) =>
        tx.execute(sql`update test_records set standing = 'ended' where id = ${subject.id}::uuid`),
      ),
    ).toEqual({ outcome: 'refused', reason: 'archived' });
  });
});

describe('a member who goes during a send', () => {
  it('after the last look: the message is not stored, and no place is used up', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId, subject } = await discussionOf(db(), [ann, ben]);
    // A Leave holds the seats and not the room, so it can come between the look and the storing.
    const sending = db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      expect(await readWriteFacts(tx, { roomId, userId: ann, now: NOW })).toMatchObject({
        epoch: 1,
      });
      await leave(db(), roomId, ann, 1);
      await insertRoomMessage(tx, message(roomId, ann));
    });
    await expect(sending).rejects.toBeInstanceOf(RoomMemberChangedError);
    expect(await placesOf(roomId)).toEqual([]);
    expect(await roomRow(roomId)).toMatchObject({ head: 0, revision: 0 });

    // Nor under the next membership of the same person.
    await enter(db(), subject, ann, { rejoinEpoch: 1 });
    for (const store of [insertRoomMessage, insertWaitingRoomMessage]) {
      const again = db().transaction(async (tx) => {
        await lockRoom(tx, roomId);
        await store(tx, message(roomId, ann));
      });
      await expect(again).rejects.toBeInstanceOf(RoomMemberChangedError);
    }
    expect(await placesOf(roomId)).toEqual([]);
    await say(db(), roomId, ben, 'First');
    expect(await placesOf(roomId)).toEqual([1]);
  });

  it('after the storing: the Leave waits for the message, which stays', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const { gone } = await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      await insertRoomMessage(tx, message(roomId, ann));
      const leaving = leave(db(), roomId, ann, 1);
      await waiting(db());
      return { gone: leaving };
    });
    expect(await gone).toEqual({ outcome: 'left', epoch: 1 });
    expect(await placesOf(roomId)).toEqual([1]);
  });
});

describe('taking a message away', () => {
  it('during a send: the room names the newest one that is left, in either order', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const first = await say(db(), roomId, ann, 'First');
    const second = await say(db(), roomId, ann, 'Second');

    const { sent } = await db().transaction(async (tx) => {
      await takeAwayRoomMessage(tx, { roomId, messageId: second, by: 'author', now: NOW });
      const sending = send(db(), { roomId, userId: ben, body: 'Third' });
      await waiting(db());
      return { sent: sending };
    });
    const third = await sent;
    expect(third.outcome).toBe('sent');
    expect(await roomRow(roomId)).toEqual({
      head: 3,
      revision: 4,
      last: 'id' in third ? third.id : null,
    });

    const { taken } = await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      const taking = takeAway(roomId, 'id' in third ? third.id : '', 'author');
      await waiting(db());
      await insertRoomMessage(tx, message(roomId, ben));
      return { taken: taking };
    });
    expect(await taken).toBe(true);
    const places = (await page(roomId, ann)).map(({ position, removed }) => [position, removed]);
    expect(places).toEqual([
      [1, false],
      [2, true],
      [3, true],
      [4, false],
    ]);
    expect((await roomRow(roomId))?.last).not.toBe(first);
    // Every change has a number of its own: who asks for what is new since one misses none.
    const { rows } = await readRoomLog(db(), roomId, { after: 0, upTo: 99 }, 10);
    expect(rows.map(({ position, revision }) => [position, revision])).toEqual([
      [1, 1],
      [2, 3],
      [4, 5],
      [3, 6],
    ]);
    expect(await roomRow(roomId)).toMatchObject({ head: 4, revision: 6 });
  });

  it('by many at once is done once, and is told once', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'Gone soon');
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => takeAway(roomId, id, 'author')),
    );
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await roomRow(roomId)).toEqual({ head: 1, revision: 2, last: null });
    expect(await toldOf(db(), roomId)).toEqual([
      { t: 'room', r: roomId, v: 1 },
      { t: 'room', r: roomId, v: 2 },
    ]);
    expect(await toldOf(db(), id)).toEqual([{ flagsOf: id, adminId: null }]);
  });

  it('of the platform and then of its author never comes back', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'Two reasons');
    expect(await takeAway(roomId, id, 'platform')).toBe(true);
    expect(await takeAway(roomId, id, 'author')).toBe(false);
    const [row] = await db().execute<{ by: string }>(
      sql`select removed_by as "by" from room_messages where id = ${id}::uuid`,
      'objects',
    );
    expect(row?.by).toBe('author');
    const [shown] = await page(roomId, ann);
    expect(shown).toMatchObject({ removed: true, body: null, senderId: null });
  });
});

describe('a message whose file is looked at first', () => {
  async function waitingMessage(): Promise<{ roomId: string; ann: string; id: string }> {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann, await user(db())]);
    const waiter = message(roomId, ann);
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      await insertWaitingRoomMessage(tx, waiter);
    });
    return { roomId, ann, id: waiter.id };
  }

  it('gets the next place there is then, once, whoever settles it', async () => {
    const { roomId, ann, id } = await waitingMessage();
    expect(await placesOf(roomId)).toEqual([null]);
    await say(db(), roomId, ann, 'Meanwhile');
    const settle = (work: (tx: Tx) => Promise<boolean>) =>
      db().transaction(async (tx) => {
        await lockRoom(tx, roomId);
        return work(tx);
      });
    const place = { id, roomId, senderId: ann, status: 'sent' as const, now: NOW };
    const answers = await Promise.all([
      settle((tx) => placeRoomMessage(tx, place)),
      settle((tx) => placeRoomMessage(tx, place)),
      settle((tx) => blockRoomMessage(tx, { id, roomId, now: NOW })),
    ]);
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it('that is refused has no place, and only its author reads of it', async () => {
    const { roomId, ann, id } = await waitingMessage();
    expect(await db().transaction((tx) => blockRoomMessage(tx, { id, roomId, now: NOW }))).toBe(
      true,
    );
    expect(await page(roomId, ann)).toEqual([]);
    const { rows } = await readRoomLog(db(), roomId, { after: 0, upTo: 9 }, 10);
    expect(rows).toMatchObject([{ id, status: 'blocked', position: null, sentRevision: null }]);
  });
});

describe('who reads what', () => {
  it('nobody reads who is blocked either way, also in an answer, until the block is lifted', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben, cam]);
    const first = await say(db(), roomId, ann, 'From the blocked one');
    await say(db(), roomId, ben, 'From the other one');
    await db().execute(sql`insert into blocks values (${ben}::uuid, ${ann}::uuid)`);

    const senders = async (viewer: string) =>
      (await page(roomId, viewer)).map(({ senderId }) => senderId);
    expect(await senders(ann)).toEqual([ann]);
    expect(await senders(ben)).toEqual([ben]);
    expect(await senders(cam)).toEqual([ann, ben]);
    expect(await selectRoomExcerpts(db(), ben, [{ id: first, floor: 0 }])).toEqual(new Map());
    expect((await selectRoomExcerpts(db(), cam, [{ id: first, floor: 0 }])).size).toBe(1);

    await db().execute(sql`delete from blocks where blocker_id = ${ben}::uuid`);
    expect(await senders(ben)).toEqual([ann, ben]);
  });

  it('nor who is suspended, nor what is held but its author, nor what is below the floor', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    await say(db(), roomId, ann, 'One');
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      await insertRoomMessage(tx, { ...message(roomId, ann), status: 'held' });
    });
    const places = async (viewer: string, floor = 0) =>
      (await page(roomId, viewer, floor)).map(({ position }) => position);
    expect(await places(ann)).toEqual([1, 2]);
    expect(await places(ben)).toEqual([1]);
    expect(await places(ben, 1)).toEqual([]);
    expect((await roomRow(roomId))?.head).toBe(2);
    await db().execute(sql`update users set status = 'suspended' where id = ${ann}::uuid`);
    expect(await places(ben)).toEqual([]);
  });
});
