import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  markAttachmentObjectsDeleted,
  readConversationAttachmentKeys,
  readLargestAttachmentAccount,
  readMessageOriginals,
  refuseWaitingInConversations,
  selectOrphanedChatKeys,
  sumAttachmentBytes,
} from './attachment-end.ts';
import { markAttachmentBlocked, markAttachmentReady } from './attachments.ts';
import { ReportTargetGoneError, copyConversationForReport } from './copies.ts';
import type { Tx } from './database.ts';
import {
  clearSharedUserMessages,
  directEndings,
  lockConversationsWith,
  reassignConversations,
  trimHeldConversations,
} from './direct-text-end.ts';
import { createGroup, groupRooms } from './groups.ts';
import { lockRoom } from './send.ts';
import { isoInstant } from './sql.ts';
import { testDatabase } from './testing/database.ts';
import {
  DAY_MS,
  NOW,
  attach,
  decide,
  discussionOf,
  host,
  keep,
  later,
  pairOf,
  say,
  sayWaiting,
  send,
  toldOf,
  upload,
  user,
  waiting,
  writeDirect,
} from './testing/world.ts';
import { roomEndings, selectOwnRoomMessages } from './text-end.ts';

const db = testDatabase();
const endings = roomEndings(host);
const direct = directEndings(host);
const daysAgo = (days: number): Date => later(-days * DAY_MS);

type Message = {
  id: string;
  body: string | null;
  sender: string | null;
  position: number;
  revision: number;
  by: string | null;
  removed: string | null;
  purged: string | null;
};

const messagesOf = async (roomId: string): Promise<Message[]> => [
  ...(await db().execute<Message>(
    sql`select id, body, sender_id as sender, position::int as position, revision::int as revision,
               removed_by as by, ${isoInstant(sql`deleted_at`)} as removed,
               ${isoInstant(sql`purged_at`)} as purged
        from room_messages where room_id = ${roomId}::uuid order by position`,
    'objects',
  )),
];

async function roomRow(roomId: string) {
  const [row] = await db().execute<{
    revision: number;
    reset: number;
    last: string | null;
    updated: string;
  }>(
    sql`select revision::int as revision, reset_revision::int as reset, last_message_id as last,
               updated_at::text as updated
        from rooms where id = ${roomId}::uuid`,
    'objects',
  );
  return row;
}

const endOwn = (roomId: string, userId: string, messageIds: readonly string[]) =>
  db().transaction((tx) =>
    endings.endOwnRoomMessages(tx, { userId, roomId, messageIds, now: NOW }),
  );

const takeAway = async (messageId: string, at: Date): Promise<void> => {
  await db().execute(
    sql`update room_messages set deleted_at = ${at.toISOString()}::timestamptz, removed_by = 'author'
        where id = ${messageId}::uuid`,
  );
};

describe('the messages of an account that goes', () => {
  it('leave an empty place each, and what others wrote', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const first = await say(db(), roomId, ann, 'First');
    const answer = await say(db(), roomId, ben, 'Answer');
    const last = await say(db(), roomId, ann, 'Last');
    await attach(db(), ann, { roomMessageId: first });
    const before = await roomRow(roomId);

    expect(await endOwn(roomId, ann, [first, answer, last])).toBe(2);

    const all = await messagesOf(roomId);
    const empty = { body: null, sender: null, by: 'author' };
    const revision = before?.revision ?? 0;
    expect(all).toMatchObject([
      { id: first, position: 1, ...empty, revision: revision + 1 },
      { id: answer, position: 2, body: 'Answer', sender: ben, removed: null },
      { id: last, position: 3, ...empty, revision: revision + 2 },
    ]);
    expect(all[0]?.purged).not.toBeNull();
    // The newest message is the other person's now, and a closed group would not grow younger by it.
    expect(await roomRow(roomId)).toEqual({ ...before, revision: revision + 2, last: answer });
    const [{ files } = { files: -1 }] = await db().execute<{ files: number }>(
      sql`select count(*)::int as files from chat_attachments where room_message_id = ${first}::uuid`,
      'objects',
    );
    expect(files).toBe(0);
    expect(await toldOf(db(), first)).toEqual([{ flagsGoneOf: [first, answer, last] }]);
    const told = await toldOf(db(), roomId);
    expect(told.at(-1)).toEqual({ t: 'room', r: roomId, v: revision + 2 });

    // The second time changes nothing and tells nobody.
    expect(await endOwn(roomId, ann, [first, last])).toBe(0);
    expect((await roomRow(roomId))?.revision).toBe(revision + 2);
    expect(await toldOf(db(), roomId)).toEqual(told);
  });

  it('are found a room at a time, with their objects, but those that are kept', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const rooms = [
      (await discussionOf(db(), [ann, ben])).roomId,
      (await discussionOf(db(), [ann, ben])).roomId,
    ].sort();
    const said = new Map<string, string[]>();
    for (const roomId of rooms) {
      await say(db(), roomId, ben, 'Not theirs');
      said.set(roomId, [
        await say(db(), roomId, ann, 'One'),
        await say(db(), roomId, ann, 'Two'),
        await say(db(), roomId, ann, 'Three'),
      ]);
    }
    const [first = '', second = ''] = rooms;
    const [one = '', two = '', three = ''] = said.get(first) ?? [];
    const file = await attach(db(), ann, { roomMessageId: one });
    const next = (keepIds: string[], limit = 10) =>
      selectOwnRoomMessages(db(), { userId: ann, keep: keepIds, limit });
    const found = await next([two]);
    expect(found?.roomId).toBe(first);
    expect(new Set(found?.messages.map(({ id }) => id))).toEqual(new Set([one, three]));
    expect(found?.messages.find(({ id }) => id === one)).toEqual({
      id: one,
      objectKeys: [...file.keys, file.upload.key],
      uploadIds: [file.upload.id],
    });
    // An original that is gone is not named again.
    await db().execute(
      sql`update uploads set object_deleted_at = now() where id = ${file.upload.id}::uuid`,
    );
    expect((await next([two, three]))?.messages).toEqual([
      { id: one, objectKeys: file.keys, uploadIds: [] },
    ]);
    expect((await next([], 2))?.messages).toHaveLength(2);
    expect((await next([one, two, three]))?.roomId).toBe(second);
    expect(await next([...said.values()].flat())).toBeNull();
  });

  it('end while others write, and no two changes have one revision', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const own: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      own.push(await say(db(), roomId, ann, `Mine ${String(n)}`));
    }
    await Promise.all([
      endOwn(roomId, ann, own.slice(0, 3)),
      endOwn(roomId, ann, own.slice(3)),
      ...Array.from({ length: 4 }, () => send(db(), { roomId, userId: ben })),
    ]);
    const all = await messagesOf(roomId);
    expect(new Set(all.map(({ revision }) => revision)).size).toBe(10);
    expect(Math.max(...all.map(({ revision }) => revision))).toBe(
      (await roomRow(roomId))?.revision,
    );
    expect(all.filter(({ sender }) => sender === null)).toHaveLength(6);
  });

  it('that a report keeps are taken from everybody, for good and once', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const [kept, removed] = [
      await say(db(), roomId, ann, 'Kept'),
      await say(db(), roomId, ann, 'Removed'),
    ];
    await db().execute(
      sql`update room_messages set removed_by = 'platform', deleted_at = ${daysAgo(3).toISOString()}::timestamptz
          where id = ${removed}::uuid`,
    );
    const withdraw = () =>
      endings.withdrawKeptRoomMessages(db(), { messageIds: [kept, removed], now: NOW });
    const counts = await Promise.all([withdraw(), withdraw(), withdraw()]);
    expect(counts.sort()).toEqual([0, 0, 2]);
    const [first, second] = await messagesOf(roomId);
    expect(first).toMatchObject({
      body: 'Kept',
      sender: ann,
      by: 'author',
      removed: NOW.toISOString(),
    });
    expect(second).toMatchObject({
      body: 'Removed',
      by: 'author',
      removed: daysAgo(3).toISOString(),
    });
    const room = await roomRow(roomId);
    // Whoever has read them reads the room anew.
    expect(room?.reset).toBe(room?.revision);
    expect(room?.last).toBeNull();
    expect((await toldOf(db(), roomId)).at(-1)).toEqual({
      t: 'room',
      r: roomId,
      v: room?.revision,
      z: 1,
    });
    expect(await withdraw()).toBe(0);
  });

  it('that a report keeps go at a revision of their own while others write', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const kept = await say(db(), roomId, ann, 'Kept');
    let withdrawn: Promise<number> | undefined;
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      withdrawn = endings.withdrawKeptRoomMessages(db(), { messageIds: [kept], now: NOW });
      await waiting(db());
      await tx.execute(sql`update rooms set revision = revision + 1 where id = ${roomId}::uuid`);
    });
    expect(await withdrawn).toBe(1);
    expect((await messagesOf(roomId))[0]?.revision).toBe((await roomRow(roomId))?.revision);
  });
});

describe('a message that was taken away', () => {
  const which = { removedBefore: daysAgo(14), now: NOW, held: [] as string[] };

  async function removed(at = daysAgo(15)) {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'Taken away');
    const file = await attach(db(), ann, { roomMessageId: id });
    await takeAway(id, at);
    return { roomId, id, file, userId: ann };
  }

  const purge = (roomId: string, messageIds: string[], more: Partial<typeof which> = {}) =>
    db().transaction((tx) =>
      endings.purgeRoomMessages(tx, { ...which, ...more, roomId, messageIds }),
    );

  async function found(roomId: string, more: Partial<typeof which> = {}): Promise<string[]> {
    const rooms = await endings.selectPurgeableRoomMessages(db(), {
      ...which,
      ...more,
      limit: 1000,
    });
    const ids = rooms.find((room) => room.roomId === roomId)?.messages.map(({ id }) => id) ?? [];
    const asked = (await messagesOf(roomId)).map(({ id }) => id);
    const still = await endings.selectStillPurgeable(db(), {
      ...which,
      ...more,
      messageIds: asked,
    });
    expect([...still].sort()).toEqual([...ids].sort());
    return ids;
  }

  it('is cleared after its days, with its file, and the room does not change by it', async () => {
    const { roomId, id, file, userId } = await removed();
    const [recent, standing] = [
      await say(db(), roomId, userId, 'Recent'),
      await say(db(), roomId, userId, 'Standing'),
    ];
    await takeAway(recent, daysAgo(13));
    const before = await roomRow(roomId);
    const rooms = await endings.selectPurgeableRoomMessages(db(), { ...which, limit: 1000 });
    expect(rooms.find((room) => room.roomId === roomId)?.messages).toEqual([
      { id, objectKeys: [...file.keys, file.upload.key], uploadIds: [file.upload.id] },
    ]);
    expect(await found(roomId)).toEqual([id]);
    expect(await purge(roomId, [id, recent, standing])).toBe(1);
    expect(await messagesOf(roomId)).toMatchObject([
      { body: null, sender: userId, purged: NOW.toISOString() },
      { body: 'Recent', purged: null },
      { body: 'Standing', purged: null },
    ]);
    expect(await roomRow(roomId)).toEqual(before);
    expect(await selectOrphanedChatKeys(db(), file.keys)).toEqual(file.keys);
    expect(await found(roomId)).toEqual([]);
    expect(await purge(roomId, [id])).toBe(0);
  });

  it('stays while a report or a court needs it, or a copy of it is being made', async () => {
    const { roomId, id } = await removed();
    for (const [what, target] of [
      ['report', id],
      ['hold', id],
      ['hold', roomId],
    ] as const) {
      await keep(db(), what, target);
      expect(await found(roomId)).toEqual([]);
      expect(await purge(roomId, [id])).toBe(0);
      await decide(db(), target);
    }
    for (const held of [[id], [roomId]]) {
      expect(await found(roomId, { held })).toEqual([]);
      expect(await purge(roomId, [id], { held })).toBe(0);
    }
    await keep(db(), 'report', id, later(DAY_MS));
    expect(await found(roomId)).toEqual([]);
    expect(await found(roomId, { now: later(2 * DAY_MS) })).toEqual([id]);
    expect(await purge(roomId, [id], { now: later(2 * DAY_MS) })).toBe(1);
  });

  it('stays when a report on it comes while it is being cleared', async () => {
    const { roomId, id } = await removed();
    let purged: Promise<number> | undefined;
    await db().transaction(async (tx) => {
      // As a report is stored: under the row of the room.
      await lockRoom(tx, roomId);
      purged = purge(roomId, [id]);
      await waiting(db());
      await keep(tx, 'report', id);
    });
    expect(await purged).toBe(0);
    expect((await messagesOf(roomId))[0]?.body).toBe('Taken away');
  });
});

describe('a group that nobody is in', () => {
  const which = { closedBefore: daysAgo(30), now: NOW, held: [] as string[] };

  async function closed(messages: number) {
    const [ann, roomId] = [await user(db()), randomUUID()];
    await db().transaction((tx) =>
      createGroup(tx, { roomId, ownerId: ann, name: 'Fixture group', now: daysAgo(90) }),
    );
    const ids: string[] = [];
    for (let n = 0; n < messages; n += 1) {
      ids.push(await say(db(), roomId, ann, `Words ${String(n)}`));
    }
    await db().transaction((tx) =>
      groupRooms(host).leaveGroup(tx, { roomId, userId: ann, epoch: 1, now: daysAgo(31) }),
    );
    return { roomId, ids, ann };
  }

  const ended = async (roomId: string, more: Partial<typeof which> = {}): Promise<boolean> => {
    const input = { ...which, ...more };
    const groups = await endings.selectEndedGroups(db(), {
      ...input,
      after: '00000000-0000-0000-0000-000000000000',
      limit: 1000,
    });
    const messages = await endings.selectGroupMessages(db(), { ...input, roomId, limit: 1 });
    expect(messages !== null).toBe(groups.includes(roomId));
    return messages !== null;
  };

  const end = (roomId: string, messageIds: string[], more: Partial<typeof which> = {}) =>
    db().transaction((tx) =>
      endings.endGroupMessages(tx, { ...which, ...more, roomId, messageIds }),
    );

  it('goes with its messages, a batch at a time', async () => {
    const { roomId, ids, ann } = await closed(3);
    const file = await attach(db(), ann, { roomMessageId: ids[0] ?? '' });
    expect(await ended(roomId)).toBe(true);
    const next = () => endings.selectGroupMessages(db(), { ...which, roomId, limit: 2 });
    expect(await next()).toEqual([
      { id: ids[0], objectKeys: [...file.keys, file.upload.key], uploadIds: [file.upload.id] },
      { id: ids[1], objectKeys: [], uploadIds: [] },
    ]);
    expect(await end(roomId, ids.slice(0, 2))).toBe('more');
    expect((await next())?.map(({ id }) => id)).toEqual([ids[2]]);
    expect(await end(roomId, ids.slice(2))).toBe('gone');
    expect(await roomRow(roomId)).toBeUndefined();
    expect(await selectOrphanedChatKeys(db(), file.keys)).toEqual(file.keys);
    expect(await toldOf(db(), ids[2] ?? '')).toContainEqual({ flagsGoneOf: [ids[2]] });
    expect(await end(roomId, [])).toBe('kept');
  });

  it('stays while something needs it, somebody is in it or it closed a short while ago', async () => {
    const { roomId, ids, ann } = await closed(1);
    const [id = ''] = ids;
    for (const [what, target] of [
      ['report', id],
      ['hold', id],
      ['report', roomId],
      ['hold', roomId],
    ] as const) {
      await keep(db(), what, target);
      expect(await ended(roomId)).toBe(false);
      expect(await end(roomId, ids)).toBe('kept');
      await decide(db(), target);
    }
    for (const more of [{ held: [id] }, { held: [roomId] }, { closedBefore: daysAgo(32) }]) {
      expect(await ended(roomId, more)).toBe(false);
      expect(await end(roomId, ids, more)).toBe('kept');
    }
    for (const [change, back] of [
      [
        sql`update room_members set status = 'active', ended_at = null where user_id = ${ann}::uuid`,
        sql`update room_members set status = 'left', ended_at = now() where user_id = ${ann}::uuid`,
      ],
      [
        sql`update rooms set state = 'hidden' where id = ${roomId}::uuid`,
        sql`update rooms set state = 'archived' where id = ${roomId}::uuid`,
      ],
    ] as const) {
      await db().execute(change);
      expect(await ended(roomId)).toBe(false);
      await db().execute(back);
    }
    expect(await messagesOf(roomId)).toHaveLength(1);
    expect(await end(roomId, ids)).toBe('gone');
  });

  it('stays without a message too, when a court wants the group', async () => {
    const { roomId } = await closed(0);
    await keep(db(), 'hold', roomId);
    expect(await ended(roomId)).toBe(false);
    expect(await end(roomId, [])).toBe('kept');
    await decide(db(), roomId);
    expect(await end(roomId, [])).toBe('gone');
  });

  it('stays when a report on it comes while it is being deleted', async () => {
    const { roomId, ids } = await closed(1);
    let outcome: Promise<string> | undefined;
    await db().transaction(async (tx) => {
      await lockRoom(tx, roomId);
      outcome = end(roomId, ids);
      await waiting(db());
      await keep(tx, 'report', roomId);
    });
    expect(await outcome).toBe('kept');
    expect(await messagesOf(roomId)).toHaveLength(1);
  });
});

type Stored = {
  id: string;
  body: string | null;
  media: string | null;
  status: string;
  shared: string | null;
  sender: string;
};

const directOf = async (conversationId: string): Promise<Stored[]> => [
  ...(await db().execute<Stored>(
    sql`select id, body, media_key as media, status, shared_id as shared, sender_id as sender
        from messages where conversation_id = ${conversationId}::uuid order by id`,
    'objects',
  )),
];

const inTx = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => db().transaction(work);
const removedBefore = daysAgo(14);
const lockConversation = (tx: Tx, id: string) =>
  tx.execute(sql`select 1 from conversations where id = ${id}::uuid for no key update`);
const clearRemoved = (tx: Tx, ids: string[]) =>
  direct.clearRemovedMessageContent(tx, { removedBefore, ids });

describe('a message between two people that was removed', () => {
  it('is cleared after its days, unless a report in its conversation or a court needs it', async () => {
    const { ann, conversationId } = await pairOf(db());
    const old = await writeDirect(db(), conversationId, ann, {
      mediaKey: 'messages/a.jpg',
      removedAt: daysAgo(15),
    });
    const file = await attach(db(), ann, { messageId: old });
    const recent = await writeDirect(db(), conversationId, ann, { removedAt: daysAgo(13) });
    const standing = await writeDirect(db(), conversationId, ann);
    const other = await attach(db(), ann, { messageId: standing });
    const found = async () => {
      const all = await direct.selectPurgeableRemovedMessages(db(), {
        removedBefore,
        limit: 1000,
      });
      return all.filter(({ id }) => [old, recent, standing].includes(id));
    };
    expect(await found()).toEqual([
      { id: old, objectKeys: ['messages/a.jpg', ...file.keys.slice(1)] },
    ]);
    // A report on another message of the two keeps it as well.
    await keep(db(), 'report', standing);
    expect(await found()).toEqual([]);
    await decide(db(), standing);
    await keep(db(), 'hold', old);
    expect(await found()).toEqual([]);
    await decide(db(), old);
    // One that was put back and removed again waits its days anew.
    expect(await inTx((tx) => clearRemoved(tx, [old, recent, standing]))).toBe(1);
    expect(await inTx((tx) => clearRemoved(tx, []))).toBe(0);
    expect(await directOf(conversationId)).toMatchObject([
      { id: old, body: null, media: null },
      { id: recent, body: 'Words' },
      { id: standing, body: 'Words' },
    ]);
    const keys = [...file.keys, ...other.keys];
    expect(await selectOrphanedChatKeys(db(), keys)).toEqual(file.keys);
    expect(await found()).toEqual([]);
  });

  async function removed() {
    const { ann, ben, conversationId } = await pairOf(db());
    const id = await writeDirect(db(), conversationId, ann, {
      body: 'Removed',
      mediaKey: 'messages/c.jpg',
      removedAt: daysAgo(15),
    });
    const { keys } = await attach(db(), ann, { messageId: id });
    const anchor = await writeDirect(db(), conversationId, ann);
    const clear = () => inTx((tx) => clearRemoved(tx, [id]));
    const report = (tx: Tx) =>
      copyConversationForReport(tx, {
        reporterId: ben,
        conversationId,
        anchorMessageId: anchor,
        kind: 'message',
      });
    const stays = async (): Promise<void> => {
      const [message] = await directOf(conversationId);
      expect(message).toMatchObject({ id, body: 'Removed', media: 'messages/c.jpg' });
      expect(await selectOrphanedChatKeys(db(), keys)).toEqual([]);
    };
    return { id, anchor, conversationId, clear, report, stays };
  }

  it('stays when a report or the order of a court comes after it was selected', async () => {
    const { id, anchor, clear, stays } = await removed();
    const still = async () => [
      ...(await direct.selectStillPurgeableRemoved(db(), { removedBefore, ids: [id, anchor] })),
    ];
    expect(await still()).toEqual([id]);
    for (const [what, target] of [['report', anchor] as const, ['hold', id] as const]) {
      await keep(db(), what, target);
      expect(await still()).toEqual([]);
      expect(await clear()).toBe(0);
      await stays();
      await decide(db(), target);
    }
    expect(await still()).toEqual([id]);
    expect(await clear()).toBe(1);
  });

  it('stays when a report is being stored while it is cleared', async () => {
    const { anchor, clear, report, stays } = await removed();
    let cleared: Promise<number> | undefined;
    await inTx(async (tx) => {
      // As the application does: the report first, then its copy, and nobody sees either yet.
      await keep(tx, 'report', anchor);
      const copy = await report(tx);
      expect(copy.messages[0]?.body).toBe('Removed');
      cleared = clear();
      await waiting(db());
    });
    expect(await cleared).toBe(0);
    await stays();
  });

  it('stays when a court asks for it while it is cleared', async () => {
    const { id, conversationId, clear, stays } = await removed();
    let cleared: Promise<number> | undefined;
    await inTx(async (tx) => {
      // As the application does: the conversation is held, then the order is noted.
      await lockConversation(tx, conversationId);
      await keep(tx, 'hold', id);
      cleared = clear();
      await waiting(db());
    });
    expect(await cleared).toBe(0);
    await stays();
  });

  it('a report on a conversation that goes meanwhile says so', async () => {
    const { conversationId, report } = await removed();
    let copy: Promise<unknown> | undefined;
    await inTx(async (tx) => {
      await tx.execute(sql`delete from conversations where id = ${conversationId}::uuid`);
      copy = inTx(report).catch((error: unknown) => error);
      await waiting(db());
    });
    expect(await copy).toBeInstanceOf(ReportTargetGoneError);
  });

  it('is gone from the copy of a report that comes while it goes', async () => {
    const { id, report } = await removed();
    let copy: ReturnType<typeof report> | undefined;
    await inTx(async (tx) => {
      expect(await clearRemoved(tx, [id])).toBe(1);
      copy = inTx(report);
      await waiting(db());
    });
    expect((await copy)?.messages[0]).toMatchObject({ id, body: null, media_key: null });
  });

  it('gives up the name of a refused file that nothing else finds', async () => {
    const { ann, conversationId } = await pairOf(db());
    const make = async (removedAt: Date | null, gone = true) => {
      const id = await writeDirect(db(), conversationId, ann, {
        body: null,
        status: 'blocked',
        removedAt,
      });
      const file = await attach(db(), ann, { messageId: id });
      await inTx((tx) => markAttachmentBlocked(tx, file.id));
      if (gone) {
        await inTx((tx) => markAttachmentObjectsDeleted(tx, { ids: [file.id], now: NOW }));
      }
      return { id, file };
    };
    const old = await make(daysAgo(15));
    await make(daysAgo(13));
    await make(null);
    await make(daysAgo(15), false);
    const clear = () =>
      inTx((tx) => direct.clearRefusedAttachments(tx, { removedBefore, limit: 10 }));
    await keep(db(), 'hold', old.id);
    expect(await clear()).toBe(0);
    await decide(db(), old.id);
    let cleared: Promise<number> | undefined;
    await inTx(async (tx) => {
      await lockConversation(tx, conversationId);
      await keep(tx, 'hold', old.id);
      cleared = clear();
      await waiting(db());
    });
    expect(await cleared).toBe(0);
    await decide(db(), old.id);
    expect(await clear()).toBe(1);
    expect(await clear()).toBe(0);
  });

  it('loses the photo that was refused, and no other one', async () => {
    const { ann, conversationId } = await pairOf(db());
    const photo = { body: null, mediaKey: 'messages/b.jpg' };
    const blocked = await writeDirect(db(), conversationId, ann, { ...photo, status: 'blocked' });
    const sent = await writeDirect(db(), conversationId, ann, photo);
    const clear = (ids: string[]) => inTx((tx) => direct.clearBlockedMessageMedia(tx, ids));
    let cleared: Promise<number> | undefined;
    await inTx(async (tx) => {
      await lockConversation(tx, conversationId);
      await keep(tx, 'hold', blocked);
      cleared = clear([blocked, sent]);
      await waiting(db());
    });
    expect(await cleared).toBe(0);
    await decide(db(), blocked);
    expect(await clear([blocked, sent])).toBe(1);
    expect(await clear([])).toBe(0);
    expect((await directOf(conversationId)).map(({ media }) => media)).toEqual([
      null,
      'messages/b.jpg',
    ]);
  });
});

describe('the conversations of an account that goes', () => {
  it('are held for whoever asks a last time what is needed, and no other one is', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const other = await pairOf(db());
    for (const person of [ann, ben]) {
      let reported: Promise<unknown> | undefined;
      await inTx(async (tx) => {
        await lockConversationsWith(tx, person);
        await inTx((free) => lockConversation(free, other.conversationId));
        reported = inTx((late) => lockConversation(late, conversationId));
        await waiting(db());
      });
      await reported;
    }
  });

  const lastOf = async (conversationId: string) => {
    const [row] = await db().execute<{ last: string | null; preview: string | null }>(
      sql`select last_message_id as last, last_preview as preview from conversations
          where id = ${conversationId}::uuid`,
      'objects',
    );
    return row;
  };
  const point = async (conversationId: string, messageId: string) => {
    await db().execute(
      sql`update conversations set last_message_id = ${messageId}::uuid, last_preview = 'Words'
          where id = ${conversationId}::uuid`,
    );
  };

  it('forget the card of that account wherever it was sent', async () => {
    const gone = await user(db());
    const [one, two] = [await pairOf(db()), await pairOf(db())];
    const card = { body: null, sharedUser: gone };
    // Two cards in one conversation, the first one of them not its newest message.
    await writeDirect(db(), one.conversationId, one.ann, card);
    const last = await writeDirect(db(), one.conversationId, one.ann, card);
    await point(one.conversationId, last);
    await writeDirect(db(), two.conversationId, two.ann, card);
    const words = await writeDirect(db(), two.conversationId, two.ben);
    await point(two.conversationId, words);
    expect(await inTx((tx) => clearSharedUserMessages(tx, gone))).toBe(3);
    expect((await directOf(one.conversationId)).map(({ shared }) => shared)).toEqual([null, null]);
    expect(await lastOf(one.conversationId)).toEqual({ last, preview: null });
    expect(await lastOf(two.conversationId)).toEqual({ last: words, preview: 'Words' });
    expect(await inTx((tx) => clearSharedUserMessages(tx, gone))).toBe(0);
  });

  it('keep only what a report needs, in the name of another account', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const other = await pairOf(db());
    const elsewhere = await writeDirect(db(), other.conversationId, other.ann);
    const kept = await writeDirect(db(), conversationId, ann, { body: 'Reported' });
    await writeDirect(db(), conversationId, ben, { body: 'Answer' });
    await point(conversationId, kept);
    await db().execute(
      sql`update conversation_members set muted = true, last_read_id = ${kept}::uuid, cleared_at = now()
          where user_id = ${ann}::uuid`,
    );
    const ids = [conversationId];
    await inTx((tx) => trimHeldConversations(tx, { conversationIds: [], messageIds: [] }));
    await inTx((tx) => trimHeldConversations(tx, { conversationIds: ids, messageIds: [kept] }));
    expect(await directOf(conversationId)).toMatchObject([{ id: kept, body: 'Reported' }]);
    expect(await directOf(other.conversationId)).toMatchObject([{ id: elsewhere }]);
    expect(await lastOf(conversationId)).toEqual({ last: null, preview: null });

    // An id on either side of the one that stays, so that the pair has to change places once.
    for (const to of [
      '00000000-0000-7000-8000-000000000001',
      'ffffffff-ffff-7fff-8fff-ffffffffffff',
    ]) {
      await db().execute(sql`insert into users (id) values (${to}::uuid)`);
      const [{ from } = { from: ann }] = await db().execute<{ from: string }>(
        sql`select requested_by as from from conversations where id = ${conversationId}::uuid`,
        'objects',
      );
      await inTx((tx) => reassignConversations(tx, { conversationIds: [], from, to }));
      await inTx((tx) => reassignConversations(tx, { conversationIds: ids, from, to }));
      const [row] = await db().execute(
        sql`select c.user_a = least(${to}::uuid, ${ben}::uuid) as first,
                   c.user_b = greatest(${to}::uuid, ${ben}::uuid) as second,
                   c.requested_by = ${to}::uuid as asked, m.muted, m.last_read_id as read,
                   m.cleared_at as cleared
            from conversations c
            join conversation_members m on m.conversation_id = c.id and m.user_id = ${to}::uuid
            where c.id = ${conversationId}::uuid`,
        'objects',
      );
      const anew = { muted: false, read: null, cleared: null };
      expect(row).toEqual({ first: true, second: true, asked: true, ...anew });
      expect(await directOf(conversationId)).toMatchObject([{ sender: to }]);
    }
  });

  it('refuse what still waits there, but what is kept, and wait for the job that looks at it', async () => {
    const { ann, conversationId } = await pairOf(db());
    const make = async () => {
      const id = await writeDirect(db(), conversationId, ann, {
        body: null,
        status: 'processing',
      });
      return { id, file: await attach(db(), ann, { messageId: id }) };
    };
    const [first, second, kept] = [await make(), await make(), await make()];
    const refuse = () =>
      inTx((tx) =>
        refuseWaitingInConversations(tx, { conversationIds: [conversationId], keep: [kept.id] }),
      );
    let refused: Promise<void> | undefined;
    await db().transaction(async (tx) => {
      // As the job does: the message first, then its file.
      await tx.execute(sql`select 1 from messages where id = ${first.id}::uuid for update`);
      refused = refuse();
      await waiting(db());
      await markAttachmentReady(tx, first.file.id, {
        contentType: 'application/pdf',
        sizeBytes: 9,
        width: null,
        height: null,
        durationMs: null,
        blurhash: null,
        sha256: 'b'.repeat(64),
        dhash: null,
      });
      await tx.execute(sql`update messages set status = 'sent' where id = ${first.id}::uuid`);
    });
    await refused;
    const states = await db().execute<{ id: string; status: string; state: string }>(
      sql`select m.id, m.status, a.state from messages m join chat_attachments a on a.message_id = m.id
          where m.conversation_id = ${conversationId}::uuid order by m.id`,
      'objects',
    );
    expect([...states]).toEqual([
      { id: first.id, status: 'sent', state: 'ready' },
      { id: second.id, status: 'blocked', state: 'blocked' },
      { id: kept.id, status: 'processing', state: 'processing' },
    ]);
    await refuse();
    expect(await readConversationAttachmentKeys(db(), [conversationId])).toEqual(
      [first, second, kept].flatMap(({ file }) => file.keys),
    );
    expect(await readConversationAttachmentKeys(db(), [])).toEqual([]);
  });

  it('name the originals of messages that are still in the store', async () => {
    const { ann, conversationId } = await pairOf(db());
    const [there, gone] = [await upload(db(), ann), await upload(db(), ann)];
    await db().execute(
      sql`update uploads set object_deleted_at = now() where id = ${gone.id}::uuid`,
    );
    const ids: string[] = [];
    for (const uploadId of [there.id, gone.id, null]) {
      ids.push(await writeDirect(db(), conversationId, ann, { uploadId }));
    }
    expect(await readMessageOriginals(db(), ids)).toEqual([{ uploadId: there.id, key: there.key }]);
  });
});

describe('the objects of files', () => {
  it('are counted until they are gone, for all and for the account with the most', async () => {
    const before = await sumAttachmentBytes(db());
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const files = [
      await sayWaiting(db(), { roomId, userId: ann }),
      await sayWaiting(db(), { roomId, userId: ann }),
      await sayWaiting(db(), { roomId, userId: ben }),
    ];
    const [first, second, third] = files;
    await db().execute(
      sql`update chat_attachments set size_bytes = 1000000
          where id in (${first?.id}::uuid, ${second?.id}::uuid, ${third?.id}::uuid)`,
    );
    expect((await sumAttachmentBytes(db())) - before).toBe(3_000_000);
    const most = (over: number) => readLargestAttachmentAccount(db(), over);
    expect(await most(1_500_000)).toEqual({ userId: ann, bytes: 2_000_000, accountsOver: 1 });
    expect((await most(500_000))?.accountsOver).toBe(2);

    await inTx((tx) => markAttachmentBlocked(tx, first?.id ?? ''));
    const mark = () =>
      inTx((tx) => markAttachmentObjectsDeleted(tx, { ids: files.map(({ id }) => id), now: NOW }));
    // Only of what was refused, and once.
    expect([await mark(), await mark()]).toEqual([1, 0]);
    expect((await sumAttachmentBytes(db())) - before).toBe(2_000_000);
    expect(
      await selectOrphanedChatKeys(db(), [...files.flatMap(({ keys }) => keys), 'chats/unknown']),
    ).toEqual([...(first?.keys ?? []), 'chats/unknown']);
  });
});
