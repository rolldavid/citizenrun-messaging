import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { markAttachmentReady } from './attachments.ts';
import {
  ReportTargetGoneError,
  copyConversationForReport,
  copyRoomForReport,
  readHeldAttachment,
  readMessageForLegalHold,
  readRoomMessageForLegalHold,
  selectExportMessages,
  selectHeldRoomMessages,
  selectRoomMessagesWritten,
} from './copies.ts';
import type { ExportMessage } from './copies.ts';
import type { Tx } from './database.ts';
import { createGroup } from './groups.ts';
import { lockRoom } from './send.ts';
import { testDatabase } from './testing/database.ts';
import {
  DAY_MS,
  MINUTE_MS,
  NOW,
  attach,
  discussionOf,
  host,
  later,
  pairOf,
  say,
  sayWaiting,
  send,
  user,
  waiting,
  writeDirect,
} from './testing/world.ts';
import type { Attached } from './testing/world.ts';
import { roomEndings } from './text-end.ts';

const db = testDatabase();
const inTx = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => db().transaction(work);

const ready = (id: string) =>
  inTx((tx) =>
    markAttachmentReady(tx, id, {
      contentType: 'application/pdf',
      sizeBytes: 9,
      width: null,
      height: null,
      durationMs: null,
      blurhash: null,
      sha256: 'c'.repeat(64),
      dhash: null,
    }),
  );

const setRoom = async (messageId: string, change: ReturnType<typeof sql>): Promise<void> => {
  await db().execute(sql`update room_messages set ${change} where id = ${messageId}::uuid`);
};

const fileOf = ({ keys }: Attached) => ({
  kind: 'file',
  name: 'Notes.pdf',
  object_key: keys[0],
  thumb_key: keys[1],
  poster_key: null,
});

async function many(roomId: string, userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    ids.push(await say(db(), roomId, userId, `Words ${String(n)}`));
  }
  return ids;
}

describe('the copy of a room for a report', () => {
  const copy = (roomId: string, position: number | null, floor = 0) =>
    inTx(async (tx) => {
      await lockRoom(tx, roomId);
      const anchor = position === null ? null : { position };
      return copyRoomForReport(tx, { roomId, floor, anchor });
    });

  it('holds ten messages before the reported one and ten after it, or the newest twenty', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const ids = await many(roomId, ann, 25);
    const around = await copy(roomId, 12);
    expect(around.reported_message_id).toBe(ids[11]);
    expect(around.messages.map(({ id }) => id)).toEqual(ids.slice(1, 22));
    const newest = await copy(roomId, null);
    expect([newest.room_id, newest.reported_message_id]).toEqual([roomId, null]);
    expect(newest.messages.map(({ id }) => id)).toEqual(ids.slice(5));
    // The reporter has seen nothing up to the floor.
    expect((await copy(roomId, 12, 9)).messages.map(({ id }) => id)).toEqual(ids.slice(9, 22));
    expect((await copy(roomId, null, 25)).messages).toEqual([]);
  });

  it('holds what others could read at some time, and of each message that alone', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const [plain, takenBack, seen, unseen, cleared, card] = (await many(roomId, ann, 6)) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await sayWaiting(db(), { roomId, userId: ann });
    const [shown, waits] = [
      await attach(db(), ann, { roomMessageId: plain }),
      await attach(db(), ann, { roomMessageId: seen }),
    ];
    await ready(shown.id);
    await setRoom(takenBack, sql`deleted_at = now(), removed_by = 'author'`);
    await setRoom(seen, sql`status = 'held'`);
    await setRoom(unseen, sql`status = 'held', sent_revision = null`);
    await setRoom(
      cleared,
      sql`body = null, deleted_at = now(), removed_by = 'author', purged_at = now()`,
    );
    const office = randomUUID();
    await setRoom(
      card,
      sql`body = null, sender_id = null, shared_type = 'office', shared_id = ${office}::uuid`,
    );
    const { messages } = await copy(roomId, 1);
    expect(messages).toEqual([
      {
        id: plain,
        position: 1,
        sender_id: ann,
        body: 'Words 1',
        shared: null,
        attachment: fileOf(shown),
        status: 'sent',
        removed_by: null,
        created_at: NOW.toISOString(),
      },
      expect.objectContaining({ id: takenBack, body: 'Words 2', removed_by: 'author' }),
      // Its file has not been looked at, so nobody was shown it.
      expect.objectContaining({ id: seen, status: 'held', attachment: null }),
      expect.objectContaining({
        id: card,
        sender_id: null,
        body: null,
        shared: { type: 'office', id: office },
      }),
    ]);
    expect(waits.keys).toHaveLength(2);
    for (const position of [4, 5, 99]) {
      await expect(copy(roomId, position)).rejects.toThrow('cannot be copied');
    }
  });

  it('is made before what was taken away is cleared, when both come at once', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'Reported');
    await setRoom(id, sql`deleted_at = '2027-01-01', removed_by = 'author'`);
    let purged: Promise<number> | undefined;
    const context = await inTx(async (tx) => {
      await lockRoom(tx, roomId);
      purged = inTx((other) =>
        roomEndings(host).purgeRoomMessages(other, {
          roomId,
          messageIds: [id],
          removedBefore: later(-14 * DAY_MS),
          now: NOW,
          held: [],
        }),
      );
      await waiting(db());
      return copyRoomForReport(tx, { roomId, floor: 0, anchor: { position: 1 } });
    });
    expect(context.messages[0]?.body).toBe('Reported');
    expect(await purged).toBe(1);
    await expect(copy(roomId, 1)).rejects.toThrow('cannot be copied');
  });
});

describe('the copy of a conversation for a report', () => {
  const copy = (
    of: { conversationId: string; reporterId: string },
    anchorMessageId: string,
    kind: 'message' | 'conversation' = 'message',
  ) => inTx((tx) => copyConversationForReport(tx, { ...of, anchorMessageId, kind }));

  it('holds ten before the reported one and ten after it, or it and the twenty before', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const ids: string[] = [];
    for (let n = 0; n < 25; n += 1) {
      ids.push(await writeDirect(db(), conversationId, n % 2 === 0 ? ann : ben));
    }
    const of = { conversationId, reporterId: ann };
    const around = await copy(of, ids[11] ?? '');
    expect(around.reported_message_id).toBe(ids[11]);
    expect(around.messages.map(({ id }) => id)).toEqual(ids.slice(1, 22));
    const whole = await copy(of, ids[23] ?? '', 'conversation');
    expect(whole.messages.map(({ id }) => id)).toEqual(ids.slice(3, 24));
  });

  it('holds what the reporter could see, and of each message that alone', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const at = (minutes: number) => later(minutes * MINUTE_MS);
    const write = (minutes: number, more: Parameters<typeof writeDirect>[3] = {}) =>
      writeDirect(db(), conversationId, ben, { ...more, at: at(minutes) });
    const old = await write(-60);
    await db().execute(
      sql`update conversation_members set cleared_at = ${at(-30).toISOString()}::timestamptz
          where user_id = ${ann}::uuid`,
    );
    const removed = await write(-20, { body: 'Removed', removedAt: at(-10) });
    const waits = await write(-9, { body: null, status: 'processing', mediaKey: 'messages/x' });
    await write(-8, { body: null, status: 'blocked', mediaKey: 'messages/y' });
    const photo = await write(-7, { body: null, mediaKey: 'messages/z' });
    const hidden = await write(-6, { body: 'Hidden', status: 'hidden' });
    const of = { conversationId, reporterId: ann };
    expect(await copy(of, photo)).toEqual({
      messages: [
        {
          id: removed,
          sender_id: ben,
          body: 'Removed',
          media_key: null,
          status: 'sent',
          deleted_at: at(-10).toISOString(),
          created_at: at(-20).toISOString(),
        },
        {
          id: photo,
          sender_id: ben,
          body: null,
          media_key: 'messages/z',
          status: 'sent',
          deleted_at: null,
          created_at: at(-7).toISOString(),
        },
        expect.objectContaining({ id: hidden, body: 'Hidden', status: 'hidden' }),
      ],
      reported_message_id: photo,
    });
    for (const id of [old, waits, randomUUID()]) {
      await expect(copy(of, id)).rejects.toThrow(ReportTargetGoneError);
    }
    // The other one has cleared nothing.
    expect((await copy({ conversationId, reporterId: ben }, old)).messages[0]?.id).toBe(old);
    const stranger = { conversationId, reporterId: await user(db()) };
    await expect(copy(stranger, photo)).rejects.toThrow(ReportTargetGoneError);
  });
});

describe('the messages that are held', () => {
  it('are shown to who looks at them, the oldest first, with what they carry', async () => {
    const ann = await user(db());
    const { roomId, subject } = await discussionOf(db(), [ann]);
    const [first = '', second = '', third = '', open = ''] = await many(roomId, ann, 4);
    const file = await attach(db(), ann, { roomMessageId: first });
    await ready(file.id);
    for (const id of [first, second, third]) {
      await setRoom(id, sql`status = 'held'`);
    }
    await setRoom(first, sql`sent_revision = null`);
    await setRoom(third, sql`deleted_at = now(), removed_by = 'author'`);
    const held = (more: { roomId?: string | null; after?: string; limit?: number } = {}) =>
      selectHeldRoomMessages(db(), { roomId, after: null, limit: 10, ...more });
    expect(await held()).toEqual([
      {
        id: first,
        roomId,
        roomKind: 'discussion',
        subject,
        position: 1,
        senderId: ann,
        body: 'Words 1',
        shared: null,
        attachment: fileOf(file),
        createdAt: NOW.toISOString(),
        wasShown: false,
      },
      expect.objectContaining({ id: second, attachment: null, wasShown: true }),
    ]);
    expect((await held({ after: first })).map(({ id }) => id)).toEqual([second]);
    expect(await held({ limit: 1 })).toHaveLength(1);
    expect(await held({ roomId: randomUUID() })).toEqual([]);
    const everywhere = (await held({ roomId: null, limit: 100 })).map(({ id }) => id);
    expect(everywhere).toEqual(expect.arrayContaining([first, second]));
    expect(everywhere).not.toContain(open);
  });
});

describe('a message a court wants kept', () => {
  it('is read with its text whatever became of it, and holds who wrote it, the room and itself', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const id = await say(db(), roomId, ann, 'Kept');
    const file = await attach(db(), ann, { roomMessageId: id });
    await setRoom(id, sql`deleted_at = now(), removed_by = 'platform'`);
    let sent: ReturnType<typeof send> | undefined;
    await inTx(async (tx) => {
      expect(await readRoomMessageForLegalHold(tx, id)).toEqual({
        roomId,
        senderId: ann,
        body: 'Kept',
      });
      expect(await readHeldAttachment(tx, { roomMessageId: id })).toEqual({
        keys: file.keys,
        uploadId: file.upload.id,
        name: 'Notes.pdf',
      });
      sent = send(db(), { roomId, userId: ben });
      await waiting(db());
      const free = await db().execute(
        sql`select id from users where id = ${ann}::uuid for update skip locked`,
        'objects',
      );
      expect(free).toHaveLength(0);
    });
    expect((await sent)?.outcome).toBe('sent');
    expect(await inTx((tx) => readRoomMessageForLegalHold(tx, randomUUID()))).toBeNull();
    expect(await inTx((tx) => readHeldAttachment(tx, { roomMessageId: randomUUID() }))).toBeNull();
  });

  it('waits for who writes in the room, with the account and not the room in its hands', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const id = await say(db(), roomId, ann, 'Kept');
    let read: Promise<unknown> | undefined;
    await inTx(async (tx) => {
      // As somebody who sends: the own account, then the room.
      await tx.execute(sql`select 1 from users where id = ${ann}::uuid for no key update`);
      read = inTx((other) => readRoomMessageForLegalHold(other, id));
      await waiting(db());
      // Were the room held first, these two would wait for each other.
      await lockRoom(tx, roomId);
    });
    expect(await read).toMatchObject({ body: 'Kept' });
  });

  it('is read the same way between two people', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const id = await writeDirect(db(), conversationId, ben, {
      body: 'Kept',
      mediaKey: 'messages/k',
      removedAt: NOW,
    });
    const file = await attach(db(), ben, { messageId: id });
    await inTx(async (tx) => {
      expect(await readMessageForLegalHold(tx, id)).toEqual({
        id,
        conversationId,
        senderId: ben,
        otherId: ann,
        body: 'Kept',
        status: 'sent',
        deletedAt: NOW,
        mediaKey: 'messages/k',
        media: null,
        uploadId: null,
      });
      expect((await readHeldAttachment(tx, { messageId: id }))?.keys).toEqual(file.keys);
      const free = await db().execute(
        sql`select id from messages where id = ${id}::uuid for update skip locked`,
        'objects',
      );
      expect(free).toHaveLength(0);
    });
    expect(await inTx((tx) => readMessageForLegalHold(tx, randomUUID()))).toBeNull();
  });
});

describe('the file with a person’s own data', () => {
  it('has what they wrote in rooms and did not take back, and nothing of anybody else', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const rooms = [
      (await discussionOf(db(), [ann, ben])).roomId,
      (await discussionOf(db(), [ann, ben])).roomId,
    ].sort();
    const own: string[] = [];
    for (const roomId of rooms) {
      const theirs = await say(db(), roomId, ben, 'Secret of somebody else');
      own.push(await say(db(), roomId, ann, 'Mine'));
      await setRoom(own.at(-1) ?? '', sql`reply_to_id = ${theirs}::uuid`);
      const removed = await say(db(), roomId, ann, 'Taken back');
      await setRoom(removed, sql`deleted_at = now(), removed_by = 'author'`);
    }
    const file = await attach(db(), ann, { roomMessageId: own[0] ?? '' });
    await db().execute(
      sql`update room_members set status = 'left', ended_at = now() where user_id = ${ann}::uuid`,
    );
    const page = (after: { roomId: string; id: string } | null, limit = 10) =>
      selectRoomMessagesWritten(db(), { userId: ann, after, limit });
    const all = await page(null);
    expect(all).toEqual([
      {
        id: own[0],
        roomId: rooms[0],
        body: 'Mine',
        shared: null,
        attachment: { kind: 'file', name: 'Notes.pdf' },
        reply: true,
        at: NOW.toISOString(),
      },
      expect.objectContaining({ id: own[1], roomId: rooms[1], attachment: null }),
    ]);
    expect(JSON.stringify(all)).not.toContain(ben);
    expect(file.keys.some((key) => JSON.stringify(all).includes(key))).toBe(false);
    const [first] = await page(null, 1);
    const after = { roomId: first?.roomId ?? '', id: first?.id ?? '' };
    expect((await page(after)).map(({ id }) => id)).toEqual([own[1]]);
  });

  async function exported(userId: string): Promise<ExportMessage[][]> {
    const pages: ExportMessage[][] = [];
    await selectExportMessages(db(), userId, (page) => {
      pages.push(page);
      return Promise.resolve();
    });
    return pages;
  }

  it('has every message between two people that they can still see', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    const at = (minutes: number) => later(minutes * MINUTE_MS);
    const write = (from: string, minutes: number, more: Parameters<typeof writeDirect>[3] = {}) =>
      writeDirect(db(), conversationId, from, { ...more, at: at(minutes) });
    await write(ben, -60, { body: 'Before it was cleared' });
    await db().execute(
      sql`update conversation_members set cleared_at = ${at(-30).toISOString()}::timestamptz
          where user_id = ${ann}::uuid`,
    );
    const words = await write(ben, -20, { body: 'Hello' });
    await write(ben, -19, { body: 'Removed', removedAt: at(-1) });
    await write(ben, -18, { body: null, status: 'processing', mediaKey: 'messages/p' });
    await write(ben, -17, { body: null, status: 'blocked', mediaKey: 'messages/q' });
    const own = await write(ann, -16, { body: null, status: 'processing', mediaKey: 'messages/r' });
    const [mine, theirs] = [
      await write(ann, -15, { body: 'My file' }),
      await write(ben, -14, { body: 'Their file' }),
    ];
    await attach(db(), ann, { messageId: mine });
    await attach(db(), ben, { messageId: theirs });
    const base = {
      conversationId,
      otherId: ben,
      hasPhoto: false,
      attachment: null,
      sharedType: null,
      sharedId: null,
    };
    expect(await exported(ann)).toEqual([
      [
        { ...base, id: words, fromUser: false, body: 'Hello', createdAt: at(-20).toISOString() },
        {
          ...base,
          id: own,
          fromUser: true,
          body: null,
          hasPhoto: true,
          createdAt: at(-16).toISOString(),
        },
        {
          ...base,
          id: mine,
          fromUser: true,
          body: 'My file',
          attachment: { kind: 'file', name: 'Notes.pdf' },
          createdAt: at(-15).toISOString(),
        },
        // The name of a file belongs to who sent it.
        {
          ...base,
          id: theirs,
          fromUser: false,
          body: 'Their file',
          attachment: { kind: 'file', name: null },
          createdAt: at(-14).toISOString(),
        },
      ],
    ]);
    // Nothing of a conversation with somebody whose account is going.
    await db().execute(sql`update users set status = 'deleting' where id = ${ben}::uuid`);
    expect(await exported(ann)).toEqual([]);
  });

  it('is read a page at a time, of one moment, and ends with what a page throws', async () => {
    const { ann, ben, conversationId } = await pairOf(db());
    await db().execute(
      sql`insert into messages (id, conversation_id, sender_id, body)
          select gen_random_uuid(), ${conversationId}::uuid, ${ben}::uuid, 'Words'
          from generate_series(1, 1001)`,
    );
    const pages: string[][] = [];
    await selectExportMessages(db(), ann, async (page) => {
      if (pages.length === 0) {
        await writeDirect(db(), conversationId, ben, { body: 'Too late' });
      }
      pages.push(page.map(({ id }) => id));
    });
    expect(pages.map((page) => page.length)).toEqual([500, 500, 1]);
    expect(pages.flat()).toEqual([...pages.flat()].sort());
    expect(new Set(pages.flat()).size).toBe(1001);
    let calls = 0;
    const read = selectExportMessages(db(), ann, () => {
      calls += 1;
      return Promise.reject(new Error('stop'));
    });
    await expect(read).rejects.toThrow('stop');
    expect(calls).toBe(1);
    const writes = selectExportMessages(db(), ann, async (_page, tx) => {
      await createGroup(tx, { roomId: randomUUID(), ownerId: ann, name: 'Never made', now: NOW });
    });
    await expect(writes).rejects.toThrow();
  });
});
