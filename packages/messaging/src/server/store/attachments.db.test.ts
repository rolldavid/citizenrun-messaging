import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  markAttachmentBlocked,
  markAttachmentReady,
  mayStillSend,
  openAttachments,
  readAttachmentTarget,
} from './attachments.ts';
import type { ReadyAttachment } from './attachments.ts';
import { memberSanctions } from './sanctions.ts';
import { roomWrites } from './send.ts';
import { testDatabase } from './testing/database.ts';
import {
  MINUTE_MS,
  NOW,
  attach,
  discussionOf,
  enter,
  host,
  later,
  leave,
  newId,
  say,
  sayWaiting,
  user,
} from './testing/world.ts';
import { selectAttachments } from './text.ts';

const db = testDatabase();
const { readOpenAttachments } = openAttachments(host);

const READY: ReadyAttachment = {
  contentType: 'application/pdf',
  sizeBytes: 38,
  width: null,
  height: null,
  durationMs: null,
  blurhash: null,
  sha256: 'a'.repeat(64),
  dhash: null,
};

const ready = (id: string, found: ReadyAttachment = READY) =>
  db().transaction((tx) => markAttachmentReady(tx, id, found));
const block = (id: string) => db().transaction((tx) => markAttachmentBlocked(tx, id));

const opens = async (viewerId: string, ...ids: string[]): Promise<string[]> => [
  ...(await readOpenAttachments(db(), { viewerId, ids, now: NOW })).keys(),
];

async function sentFile(roomId: string, userId: string) {
  const messageId = await say(db(), roomId, userId, 'With a file');
  const file = await attach(db(), userId, { roomMessageId: messageId });
  await ready(file.id);
  return { messageId, ...file };
}

/** An active conversation of two people with a file the first one sent. */
async function directFile(status: 'request' | 'active' | 'declined' = 'active') {
  const [ann, ben] = [await user(db()), await user(db())];
  const [id, messageId] = [newId(), newId()];
  await db().execute(
    sql`insert into conversations (id, user_a, user_b, status, requested_by)
        values (${id}::uuid, least(${ann}::uuid, ${ben}::uuid), greatest(${ann}::uuid, ${ben}::uuid),
                ${status}, ${ann}::uuid)`,
  );
  await db().execute(
    sql`insert into conversation_members (conversation_id, user_id)
        values (${id}::uuid, ${ann}::uuid), (${id}::uuid, ${ben}::uuid)`,
  );
  await db().execute(
    sql`insert into messages (id, conversation_id, sender_id, body)
        values (${messageId}::uuid, ${id}::uuid, ${ann}::uuid, 'With a file')`,
  );
  const file = await attach(db(), ann, { messageId });
  await ready(file.id);
  return { ann, ben, conversationId: id, messageId, ...file };
}

describe('the file of a message in a room', () => {
  it('opens for its members once it is ready, and for nobody else', async () => {
    const [ann, ben, cam] = [await user(db()), await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const messageId = await say(db(), roomId, ann, 'With a file');
    const file = await attach(db(), ann, { roomMessageId: messageId });
    expect(await opens(ben, file.id)).toEqual([]);
    await ready(file.id);
    expect(await readOpenAttachments(db(), { viewerId: ben, ids: [file.id], now: NOW })).toEqual(
      new Map([
        [
          file.id,
          {
            id: file.id,
            kind: 'file',
            objectKey: file.keys[0],
            thumbKey: file.keys[1],
            posterKey: null,
          },
        ],
      ]),
    );
    expect(await opens(ann, file.id, file.id, randomUUID())).toEqual([file.id]);
    expect(await opens(cam, file.id)).toEqual([]);
    expect(await opens(cam)).toEqual([]);
  });

  it('opens for nobody who may not read the message at the time they ask', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId, subject } = await discussionOf(db(), [ann, ben]);
    const file = await sentFile(roomId, ann);
    const during = async (change: ReturnType<typeof sql>, back: ReturnType<typeof sql>) => {
      await db().execute(change);
      const open = await opens(ben, file.id);
      await db().execute(back);
      expect(await opens(ben, file.id)).toEqual([file.id]);
      return open;
    };
    for (const [one, other] of [
      [ann, ben],
      [ben, ann],
    ]) {
      expect(
        await during(
          sql`insert into blocks (blocker_id, blocked_id) values (${one}::uuid, ${other}::uuid)`,
          sql`delete from blocks where blocker_id = ${one}::uuid`,
        ),
      ).toEqual([]);
    }
    expect(
      await during(
        sql`update users set status = 'suspended' where id = ${ann}::uuid`,
        sql`update users set status = 'active' where id = ${ann}::uuid`,
      ),
    ).toEqual([]);
    expect(
      await during(
        sql`update rooms set state = 'hidden' where id = ${roomId}::uuid`,
        sql`update rooms set state = 'open' where id = ${roomId}::uuid`,
      ),
    ).toEqual([]);
    expect(
      await during(
        sql`update room_messages set status = 'held' where id = ${file.messageId}::uuid`,
        sql`update room_messages set status = 'sent' where id = ${file.messageId}::uuid`,
      ),
    ).toEqual([]);
    expect(
      await during(
        sql`update room_members set history_floor = 1 where user_id = ${ben}::uuid`,
        sql`update room_members set history_floor = 0 where user_id = ${ben}::uuid`,
      ),
    ).toEqual([]);
    // Of somebody who was taken down nobody has a file, not even its author.
    await db().execute(
      sql`update test_records set standing = 'gone' where id = ${subject.id}::uuid`,
    );
    expect([await opens(ben, file.id), await opens(ann, file.id)]).toEqual([[], []]);
    await db().execute(
      sql`update test_records set standing = 'current' where id = ${subject.id}::uuid`,
    );
    await leave(db(), roomId, ben, 1);
    expect(await opens(ben, file.id)).toEqual([]);
    await db().transaction((tx) =>
      roomWrites(host).takeAwayRoomMessage(tx, {
        messageId: file.messageId,
        roomId,
        by: 'author',
        now: NOW,
      }),
    );
    expect(await opens(ann, file.id)).toEqual([]);
  });

  it('opens for nobody once its object is gone', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const file = await sentFile(roomId, ann);
    await db().execute(
      sql`update chat_attachments set object_deleted_at = now() where id = ${file.id}::uuid`,
    );
    expect(await opens(ann, file.id)).toEqual([]);
  });
});

describe('the file of a message between two people', () => {
  it('opens for both, and for neither while one has blocked the other', async () => {
    const { ann, ben, id } = await directFile();
    expect([await opens(ann, id), await opens(ben, id)]).toEqual([[id], [id]]);
    expect(await opens(await user(db()), id)).toEqual([]);
    await db().execute(
      sql`insert into blocks (blocker_id, blocked_id) values (${ann}::uuid, ${ben}::uuid)`,
    );
    expect([await opens(ann, id), await opens(ben, id)]).toEqual([[], []]);
  });

  it('opens no more for who has cleared the chat or declined it, and still for the other', async () => {
    const cleared = await directFile();
    await db().execute(
      sql`update conversation_members
          set cleared_at = (select max(created_at) from messages
                            where conversation_id = ${cleared.conversationId}::uuid)
          where user_id = ${cleared.ben}::uuid`,
    );
    expect(await opens(cleared.ben, cleared.id)).toEqual([]);
    expect(await opens(cleared.ann, cleared.id)).toEqual([cleared.id]);
    const declined = await directFile('declined');
    expect(await opens(declined.ben, declined.id)).toEqual([]);
    expect(await opens(declined.ann, declined.id)).toEqual([declined.id]);
  });

  it('opens for nobody once the message was removed or is not sent', async () => {
    const { ann, messageId, id } = await directFile();
    await db().execute(sql`update messages set status = 'hidden' where id = ${messageId}::uuid`);
    expect(await opens(ann, id)).toEqual([]);
    await db().execute(
      sql`update messages set status = 'sent', deleted_at = now() where id = ${messageId}::uuid`,
    );
    expect(await opens(ann, id)).toEqual([]);
  });
});

describe('looking at a file', () => {
  it('starts from its message and its upload', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const { messageId, id, upload, keys } = await sayWaiting(db(), { roomId, userId: ann });
    expect(await readAttachmentTarget(db(), id)).toEqual({
      id,
      kind: 'file',
      state: 'processing',
      message: { id: messageId, roomId },
      senderId: ann,
      removed: false,
      waiting: true,
      createdAt: NOW,
      keys: { object: keys[0], thumb: keys[1], poster: null },
      upload: {
        ...upload,
        userId: ann,
        kind: 'file',
        purpose: 'chat',
        platform: 'web',
        contentType: 'application/pdf',
        maxBytes: 100,
        objectDeletedAt: null,
      },
    });
    await db().execute(sql`delete from uploads where id = ${upload.id}::uuid`);
    expect((await readAttachmentTarget(db(), id))?.upload).toBeNull();
    expect(await readAttachmentTarget(db(), randomUUID())).toBeNull();
    const direct = await directFile();
    expect(await readAttachmentTarget(db(), direct.id)).toMatchObject({
      state: 'ready',
      message: { id: direct.messageId, conversationId: direct.conversationId },
      senderId: direct.ann,
      waiting: false,
    });
  });

  it('ends once, whichever of two comes first', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const [good, bad] = [
      await sayWaiting(db(), { roomId, userId: ann }),
      await sayWaiting(db(), { roomId, userId: ann }),
    ];
    await ready(good.id, { ...READY, width: 3, height: 2, durationMs: 9, dhash: -5n });
    await block(good.id);
    await ready(good.id);
    await block(bad.id);
    await ready(bad.id);
    const stored = await selectAttachments(db(), 'room', [good.messageId, bad.messageId]);
    expect(stored.get(good.messageId)).toMatchObject({
      state: 'ready',
      sizeBytes: 38,
      width: 3,
      height: 2,
      durationMs: 9,
    });
    expect(stored.get(bad.messageId)).toMatchObject({ state: 'blocked', sizeBytes: 40 });
  });
});

describe('the author of a message that waited', () => {
  const still = (messageId: string, roomId: string, now = NOW) =>
    db().transaction((tx) => mayStillSend(tx, { messageId, roomId, now }));

  it('may still send it as the member who sent it', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    const { messageId } = await sayWaiting(db(), { roomId, userId: ann });
    const may = { kind: 'discussion', senderId: ann, isReply: false };
    expect(await still(messageId, roomId)).toEqual(may);
    expect(await still(messageId, randomUUID())).toBeNull();
    for (const [change, back] of [
      [sql`update rooms set state = 'read_only'`, sql`update rooms set state = 'open'`],
      [sql`update users set status = 'suspended'`, sql`update users set status = 'active'`],
    ] as const) {
      const which = sql`where id in (${roomId}::uuid, ${ann}::uuid)`;
      await db().execute(sql`${change} ${which}`);
      expect(await still(messageId, roomId)).toBeNull();
      await db().execute(sql`${back} ${which}`);
      expect(await still(messageId, roomId)).toEqual(may);
    }
  });

  it('may not once they may only read, until that ends', async () => {
    const ann = await user(db());
    const { roomId } = await discussionOf(db(), [ann]);
    const { messageId } = await sayWaiting(db(), { roomId, userId: ann });
    await db().transaction((tx) =>
      memberSanctions(host).applySanction(tx, {
        roomId,
        userId: ann,
        sanction: { kind: 'read_only', until: later(MINUTE_MS) },
        reason: 'spam',
        adminId: null,
        now: NOW,
      }),
    );
    expect(await still(messageId, roomId)).toBeNull();
    expect(await still(messageId, roomId, later(2 * MINUTE_MS))).not.toBeNull();
  });

  it('is another member once they left and came back', async () => {
    const ann = await user(db());
    const { roomId, subject } = await discussionOf(db(), [ann]);
    const { messageId } = await sayWaiting(db(), { roomId, userId: ann });
    await leave(db(), roomId, ann, 1);
    expect(await still(messageId, roomId)).toBeNull();
    await enter(db(), subject, ann, { rejoinEpoch: 1, now: later(MINUTE_MS) });
    expect(await still(messageId, roomId)).toBeNull();
  });
});
