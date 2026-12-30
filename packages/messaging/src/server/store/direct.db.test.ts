import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { StartMode } from '../../schemas/messages.ts';
import { ConcurrentRepeatError } from '../direct.ts';
import type { Tx } from './database.ts';
import {
  directReads,
  findExistingMessage,
  loadLastMessageFacts,
  requestCounts,
  startCounts,
} from './direct-reads.ts';
import {
  insertMessage,
  markMessageBlocked,
  markMessageDelivered,
  removeMessage,
  restoreMessage,
  selectLastPreviews,
  selectPushPreview,
  selectThreadPage,
} from './direct-text.ts';
import { directWrites, readConversationOf, readPairId } from './direct-writes.ts';
import type { PreparedMessage, RefusedSend } from './direct-writes.ts';
import { testDatabase } from './testing/database.ts';
import { host, newId, toldOf, user, waiting } from './testing/world.ts';

const db = testDatabase();
const { loadConversationForViewer, inboxPage, requestsPage, countUnreadMessages } =
  directReads(host);
const {
  planSend,
  planStart,
  writePlanned,
  acceptConversation,
  declineConversation,
  markConversationRead,
  setConversationMuted,
  clearConversation,
  removeOwnMessage,
} = directWrites(host);

type Outcome = { status: PreparedMessage['status'] | 'repeat' } | RefusedSend;
type Words = { id?: string; body?: string; status?: PreparedMessage['status'] };

const content = ({ body = 'Words', status = 'sent' }: Words) => ({
  text: status === 'processing' ? null : body,
  prepare: (): Promise<PreparedMessage> =>
    Promise.resolve({
      status,
      uploadId: null,
      mediaKey: status === 'processing' ? `messages/${newId()}.jpg` : null,
    }),
});

/** Runs a send as a server does: the message that is there after all makes it a repeat. */
async function once(id: string, attempt: (tx: Tx) => Promise<Outcome>): Promise<Outcome> {
  try {
    return await db().transaction(attempt);
  } catch (error) {
    if (!(error instanceof ConcurrentRepeatError)) {
      throw error;
    }
    expect(await findExistingMessage(db(), id)).not.toBeNull();
    return { status: 'repeat' };
  }
}

async function sendIn(
  tx: Tx,
  viewerId: string,
  conversationId: string,
  words: Words = {},
): Promise<Outcome> {
  const { id = newId() } = words;
  const planned = await planSend(tx, { viewerId, conversationId, messageId: id, now: new Date() });
  if (!planned.ok) {
    return planned;
  }
  const { text, prepare } = content(words);
  return writePlanned(tx, {
    viewerId,
    planned,
    message: { id, body: text, shared: null },
    prepare,
  });
}

const send = (viewerId: string, conversationId: string, words: Words = {}): Promise<Outcome> => {
  const id = words.id ?? newId();
  return once(id, (tx) => sendIn(tx, viewerId, conversationId, { ...words, id }));
};

async function inTurn(tx: Tx, viewerId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${viewerId}))`);
}

async function startIn(
  tx: Tx,
  viewerId: string,
  recipientId: string,
  mode: StartMode,
  words: Words = {},
): Promise<Outcome> {
  const { id = newId() } = words;
  const planned = await planStart(tx, {
    viewerId,
    recipientId,
    messageId: id,
    mode,
    now: new Date(),
    inTurn: () => inTurn(tx, viewerId),
    mayStart: () =>
      mode === 'not_allowed' ? Promise.reject(new Error('Refused')) : Promise.resolve(mode),
  });
  if (!planned.ok) {
    return planned;
  }
  const { text, prepare } = content(words);
  return writePlanned(tx, {
    viewerId,
    planned,
    message: { id, body: text, shared: null },
    prepare,
  });
}

const start = (
  viewerId: string,
  recipientId: string,
  mode: StartMode,
  words: Words = {},
): Promise<Outcome> => {
  const id = words.id ?? newId();
  return once(id, (tx) => startIn(tx, viewerId, recipientId, mode, { ...words, id }));
};

/** Two people and the conversation the first one began. */
async function pairOf(mode: 'active' | 'request', body = 'Hello') {
  const [ann, ben] = [await user(db()), await user(db())];
  const first = newId();
  expect(await start(ann, ben, mode, { id: first, body })).toEqual({ status: 'sent' });
  const id = (await readPairId(db(), ben, ann)) ?? '';
  return { ann, ben, id, first };
}

type Stored = { status: string; requestedBy: string; lastId: string; preview: string | null };

async function stored(id: string): Promise<Stored | undefined> {
  const [row] = await db().execute<Stored>(
    sql`select status, requested_by as "requestedBy", last_message_id as "lastId",
               last_preview as preview from conversations where id = ${id}::uuid`,
    'objects',
  );
  return row;
}

async function wordsOf(id: string, viewerId: string): Promise<(string | null)[]> {
  const row = await loadConversationForViewer(db(), {
    viewerId,
    conversationId: id,
    forUpdate: false,
  });
  if (row === null) {
    return [];
  }
  const page = await selectThreadPage(db(), {
    conversationId: id,
    viewerId,
    clearedAt: row.viewer.clearedAt,
    beforeId: null,
    limit: 50,
  });
  return page.reverse().map(({ body }) => body);
}

const block = (blocker: string, blocked: string) =>
  db().execute(
    sql`insert into blocks (blocker_id, blocked_id) values (${blocker}::uuid, ${blocked}::uuid)`,
  );

const accept = (viewerId: string, conversationId: string) =>
  db().transaction((tx) => acceptConversation(tx, { viewerId, conversationId }));
const decline = (viewerId: string, conversationId: string) =>
  db().transaction((tx) => declineConversation(tx, { viewerId, conversationId }));
const read = (viewerId: string, conversationId: string, messageId: string) =>
  db().transaction((tx) => markConversationRead(tx, { viewerId, conversationId, messageId }));
const clear = (viewerId: string, conversationId: string) =>
  db().transaction((tx) => clearConversation(tx, { viewerId, conversationId }));

async function remove(viewerId: string, messageId: string) {
  const conversationId = await readConversationOf(db(), messageId);
  if (conversationId === null) {
    return null;
  }
  return db().transaction((tx) => removeOwnMessage(tx, { viewerId, conversationId, messageId }));
}

describe('a first message', () => {
  it('makes one conversation when both write to each other at once', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    let second: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      expect(await startIn(tx, ann, ben, 'active', { body: 'From Ann' })).toEqual({
        status: 'sent',
      });
      second = start(ben, ann, 'active', { body: 'From Ben' });
      await waiting(db());
    });
    expect(await second).toEqual({ status: 'sent' });
    const id = (await readPairId(db(), ann, ben)) ?? '';
    expect(await stored(id)).toMatchObject({ status: 'active', requestedBy: ann });
    expect(await wordsOf(id, ann)).toEqual(['From Ann', 'From Ben']);
    const began = (await toldOf(db(), id)).filter((note) => 'notice' in note);
    expect(began).toEqual([
      { notice: { event: 'chat_started', conversationId: id, userId: ben }, every: null },
    ]);
  });

  it('of who came second counts as an answer to a request, which is accepted first', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    let second: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      await startIn(tx, ann, ben, 'request');
      second = start(ben, ann, 'request');
      await waiting(db());
    });
    expect(await second).toEqual({ ok: false, code: 'request_not_accepted' });
  });

  it('makes the conversation itself when the other start is undone', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    let second: Promise<Outcome> | undefined;
    const undone = db().transaction(async (tx) => {
      await startIn(tx, ann, ben, 'active');
      second = start(ben, ann, 'active', { body: 'From Ben' });
      await waiting(db());
      throw new Error('Undone');
    });
    await expect(undone).rejects.toThrow('Undone');
    expect(await second).toEqual({ status: 'sent' });
    const id = (await readPairId(db(), ann, ben)) ?? '';
    expect(await stored(id)).toMatchObject({ requestedBy: ben, preview: 'From Ben' });
  });

  it('sent many times at once is one message in one conversation', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const id = newId();
    const all = await Promise.all(
      Array.from({ length: 5 }, () => start(ann, ben, 'request', { id })),
    );
    expect(all.filter((one) => 'status' in one && one.status === 'sent')).toHaveLength(1);
    expect(all.filter((one) => 'status' in one && one.status === 'repeat')).toHaveLength(4);
    const pair = (await readPairId(db(), ann, ben)) ?? '';
    expect(await wordsOf(pair, ben)).toEqual(['Words']);
    expect((await requestCounts(db(), [pair])).get(pair)).toBe(1);
  });

  it('to two people at once counts one after the other for the day', async () => {
    const [ann, ...others] = [await user(db()), await user(db()), await user(db())];
    const first = (recipientId: string) =>
      db().transaction(async (tx) => {
        const messageId = newId();
        const planned = await planStart(tx, {
          viewerId: ann,
          recipientId,
          messageId,
          mode: 'request',
          now: new Date(),
          inTurn: () => inTurn(tx, ann),
          mayStart: async () => {
            const { conversationsStartedLast24h } = await startCounts(tx, {
              viewerId: ann,
              now: new Date(),
            });
            // Long enough for the other one to count as well, were it not waiting for its turn.
            await tx.execute(sql`select pg_sleep(0.1)`);
            if (conversationsStartedLast24h > 0) {
              throw new Error('Enough for today');
            }
            return 'request';
          },
        });
        return planned.ok;
      });
    const both = await Promise.allSettled(others.map(first));
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('counts for the day: conversations begun and messages that were hidden', async () => {
    const ann = await user(db());
    const now = new Date();
    for (let n = 0; n < 3; n += 1) {
      await start(ann, await user(db()), 'request', { status: 'hidden' });
    }
    expect(await startCounts(db(), { viewerId: ann, now })).toEqual({
      conversationsStartedLast24h: 3,
      oldestStartedAt: expect.any(Date) as Date,
      hiddenOrBlockedLast24h: 3,
      thirdNewestHiddenOrBlockedAt: expect.any(Date) as Date,
    });
    const tomorrow = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    expect(await startCounts(db(), { viewerId: ann, now: tomorrow })).toMatchObject({
      conversationsStartedLast24h: 0,
      hiddenOrBlockedLast24h: 0,
    });
  });
});

describe('a further message', () => {
  it('sent twice at once is one message; the second one finds it under the lock', async () => {
    const { ann, ben, id } = await pairOf('active');
    const message = newId();
    let twin: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      await sendIn(tx, ann, id, { id: message, body: 'Once' });
      twin = send(ann, id, { id: message, body: 'Once' });
      await waiting(db());
    });
    expect(await twin).toEqual({ status: 'repeat' });
    expect(await wordsOf(id, ben)).toEqual(['Hello', 'Once']);
  });

  it('with an id that is taken in another conversation is not written', async () => {
    const one = await pairOf('active');
    const other = await pairOf('active');
    expect(await send(one.ann, one.id, { id: other.first })).toEqual({ status: 'repeat' });
    expect(await wordsOf(one.id, one.ann)).toEqual(['Hello']);
  });

  it('that is being written elsewhere with the same id is not written twice', async () => {
    const one = await pairOf('active');
    const other = await pairOf('active');
    const message = newId();
    let twin: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      await sendIn(tx, one.ann, one.id, { id: message, body: 'Here' });
      twin = send(other.ann, other.id, { id: message, body: 'There' });
      await waiting(db());
    });
    expect(await twin).toEqual({ status: 'repeat' });
    expect(await stored(other.id)).toMatchObject({ lastId: other.first, preview: 'Hello' });
  });

  it('that was written already takes no upload', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    let taken = 0;
    const again = db().transaction((tx) =>
      writePlanned(tx, {
        viewerId: ann,
        planned: {
          ok: true,
          conversationId: id,
          otherId: ben,
          plan: { resulting: 'active', created: false, stateChange: null },
        },
        message: { id: first, body: 'Hello', shared: null },
        prepare: () => {
          taken += 1;
          return content({}).prepare();
        },
      }),
    );
    await expect(again).rejects.toBeInstanceOf(ConcurrentRepeatError);
    expect(taken).toBe(0);
  });

  it('has been read by who wrote it, with everything before', async () => {
    const { ann, ben, id } = await pairOf('active');
    const answer = newId();
    await send(ben, id, { id: answer });
    const lastRead = async () =>
      (
        await loadConversationForViewer(db(), {
          viewerId: ben,
          conversationId: id,
          forUpdate: false,
        })
      )?.viewer.lastReadId;
    expect(await lastRead()).toBe(answer);
    expect(await countUnreadMessages(db(), ann)).toEqual({ messages: 1, requests: 0 });
    await db().execute(
      sql`update conversation_members set last_read_id = null where conversation_id = ${id}::uuid`,
    );
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 0 });
  });

  it('that fails after it was written leaves nothing and tells nobody', async () => {
    const { ann, id, first } = await pairOf('active');
    const message = newId();
    const failed = db().transaction(async (tx) => {
      await sendIn(tx, ann, id, { id: message, body: 'Never' });
      throw new Error('Undone');
    });
    await expect(failed).rejects.toThrow('Undone');
    expect(await stored(id)).toMatchObject({ lastId: first, preview: 'Hello' });
    expect(await toldOf(db(), message)).toEqual([]);
  });

  it.each([
    ['sent', (ann: string, _ben: string, id: string) => send(ann, id)],
    ['started', (ann: string, ben: string) => start(ann, ben, 'request')],
  ])('three go into a request, however many are %s at once', async (_how, one) => {
    const { ann, ben, id } = await pairOf('request');
    const all = await Promise.all(Array.from({ length: 6 }, () => one(ann, ben, id)));
    expect(all.filter((one) => 'status' in one)).toHaveLength(2);
    expect(all).toContainEqual({ ok: false, code: 'awaiting_reply' });
    expect((await requestCounts(db(), [id])).get(id)).toBe(3);
  });

  it('the last one of a request sent twice at once is a repeat and not one too many', async () => {
    const { ann, id } = await pairOf('request');
    await send(ann, id);
    const third = newId();
    let twin: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      expect(await sendIn(tx, ann, id, { id: third })).toEqual({ status: 'sent' });
      twin = send(ann, id, { id: third });
      await waiting(db());
    });
    expect(await twin).toEqual({ status: 'repeat' });
  });

  it('that waits is judged by the conversation it finds then', async () => {
    const { ann, ben, id } = await pairOf('request');
    let next: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      await declineConversation(tx, { viewerId: ben, conversationId: id });
      next = send(ann, id);
      await waiting(db());
    });
    expect(await next).toEqual({ ok: false, code: 'awaiting_reply' });
    const open = await pairOf('active');
    await block(open.ben, open.ann);
    expect(await send(open.ann, open.id)).toEqual({ ok: false, code: 'not_found' });
    expect(await send(open.ben, open.id)).toEqual({ ok: false, code: 'not_found' });
    expect(await send(await user(db()), open.id)).toEqual({ ok: false, code: 'not_found' });
  });

  it('waits for an answer where the application says so', async () => {
    const { ann, ben, id } = await pairOf('active');
    const asked: object[] = [];
    const held = directWrites({
      ...host,
      awaitsReply: (_tx, input) => {
        asked.push(input);
        return Promise.resolve(true);
      },
    });
    const planned = await db().transaction((tx) =>
      held.planSend(tx, {
        viewerId: ann,
        conversationId: id,
        messageId: newId(),
        now: new Date(),
      }),
    );
    expect(planned).toEqual({ ok: false, code: 'awaiting_reply' });
    expect(asked).toEqual([{ viewerId: ann, conversationId: id, otherId: ben }]);
  });

  it('tells the other one of a message, or of a request, and of a photo only once it is there', async () => {
    const { ann, ben, id, first } = await pairOf('request');
    expect(await toldOf(db(), ben)).toEqual([
      { u: ben, t: 'request', c: id },
      { u: ben, t: 'unread' },
    ]);
    await accept(ben, id);
    const [text, photo] = [newId(), newId()];
    await send(ann, id, { id: text });
    await send(ann, id, { id: photo, status: 'processing' });
    expect(await toldOf(db(), text)).toEqual([
      { u: ann, t: 'message', c: id, m: text },
      { u: ben, t: 'message', c: id, m: text },
      { notice: { event: 'message', messageId: text, recipientId: ben }, every: null },
    ]);
    expect(await toldOf(db(), photo)).toEqual([{ u: ann, t: 'message', c: id, m: photo }]);
    expect(await toldOf(db(), first)).not.toContainEqual(
      expect.objectContaining({ notice: expect.anything() as unknown }),
    );
  });
});

describe('a request', () => {
  it('accepted twice at once is accepted once, and is told once', async () => {
    const { ann, ben, id } = await pairOf('request');
    expect(await Promise.all([accept(ben, id), accept(ben, id)])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(await stored(id)).toMatchObject({ status: 'active' });
    expect((await toldOf(db(), ann)).filter((note) => 't' in note && note.t === 'request')).toEqual(
      [{ u: ann, t: 'request', c: id }],
    );
    expect(await accept(ann, (await pairOf('request')).id)).toEqual({
      ok: false,
      code: 'not_found',
    });
  });

  it('is accepted or declined, never both', async () => {
    const { ben, id } = await pairOf('request');
    let declined: ReturnType<typeof decline> | undefined;
    await db().transaction(async (tx) => {
      await acceptConversation(tx, { viewerId: ben, conversationId: id });
      declined = decline(ben, id);
      await waiting(db());
    });
    expect(await declined).toEqual({ ok: false, code: 'not_a_request' });
    expect(await stored(id)).toMatchObject({ status: 'active' });
  });

  it('is not accepted by who made it', async () => {
    const { ann, id } = await pairOf('request');
    expect(await accept(ann, id)).toEqual({ ok: false, code: 'forbidden' });
    expect(await decline(ann, id)).toEqual({ ok: false, code: 'forbidden' });
  });

  it('is declined silently, and is gone for who declined it alone', async () => {
    const { ann, ben, id } = await pairOf('request');
    const before = await toldOf(db(), ann);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 1 });
    expect(await decline(ben, id)).toEqual({ ok: true });
    expect(await toldOf(db(), ann)).toEqual(before);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 0 });
    expect(await wordsOf(id, ben)).toEqual([]);
    expect(await wordsOf(id, ann)).toEqual(['Hello']);
    expect(await send(ann, id)).toEqual({ ok: false, code: 'awaiting_reply' });
  });

  it('starts again: who declined sees nothing of what was before', async () => {
    const { ann, ben, id } = await pairOf('request');
    await decline(ben, id);
    expect(await start(ben, ann, 'active', { body: 'After all' })).toEqual({ status: 'sent' });
    expect(await stored(id)).toMatchObject({ status: 'active', requestedBy: ben });
    expect(await wordsOf(id, ben)).toEqual(['After all']);
    expect(await wordsOf(id, ann)).toEqual(['Hello', 'After all']);
  });
});

describe('the read marker', () => {
  it('goes forward only, also when two come at once, and is told in an active conversation', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    const second = newId();
    await send(ann, id, { id: second });
    await Promise.all([read(ben, id, second), read(ben, id, first)]);
    const row = await loadConversationForViewer(db(), {
      viewerId: ben,
      conversationId: id,
      forUpdate: false,
    });
    expect(row?.viewer.lastReadId).toBe(second);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 0 });
    expect(await toldOf(db(), ann)).toContainEqual({ u: ann, t: 'read', c: id, m: second });
    expect(await toldOf(db(), id)).toContainEqual({ began: id, to: ben });
  });

  it('is not told to who made a request', async () => {
    const { ann, ben, id, first } = await pairOf('request');
    expect(await read(ben, id, first)).toEqual({ ok: true });
    expect((await toldOf(db(), ann)).some((note) => 't' in note && note.t === 'read')).toBe(false);
  });

  it('goes to no message the reader may not see', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    const photo = newId();
    await send(ann, id, { id: photo, status: 'processing' });
    const refused = { ok: false, code: 'message_not_visible' };
    expect(await read(ben, id, photo)).toEqual(refused);
    expect(await read(ann, id, photo)).toEqual({ ok: true });
    expect(await read(ben, id, (await pairOf('active')).first)).toEqual(refused);
    await clear(ben, id);
    expect(await read(ben, id, first)).toEqual(refused);
  });
});

describe('taking a message away', () => {
  it('waits for a send on the same conversation, and the preview is the one that is left', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    let removed: ReturnType<typeof remove> | undefined;
    await db().transaction(async (tx) => {
      await sendIn(tx, ben, id, { body: 'An answer' });
      removed = remove(ann, first);
      await waiting(db());
    });
    expect(await removed).toEqual({ ok: true });
    expect(await stored(id)).toMatchObject({ preview: 'An answer' });
    expect(await wordsOf(id, ben)).toEqual([null, 'An answer']);
  });

  it('of the newest message is waited for by a send', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    let sent: Promise<Outcome> | undefined;
    await db().transaction(async (tx) => {
      await removeOwnMessage(tx, { viewerId: ann, conversationId: id, messageId: first });
      sent = send(ben, id, { body: 'An answer' });
      await waiting(db());
    });
    expect(await sent).toEqual({ status: 'sent' });
    expect(await stored(id)).toMatchObject({ preview: 'An answer' });
  });

  it('is done once, by its author, and leaves no preview', async () => {
    const { ann, ben, id, first } = await pairOf('active');
    expect(await remove(ben, first)).toEqual({ ok: false, code: 'forbidden' });
    expect(await Promise.all([remove(ann, first), remove(ann, first)])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(await stored(id)).toMatchObject({ lastId: first, preview: null });
    const told = (await toldOf(db(), first)).filter((note) => 't' in note && note.t === 'message');
    // Of the sending and of the removal, each to both of them.
    expect(told).toHaveLength(4);
    expect(await selectPushPreview(db(), first)).toBeNull();
    expect(await remove(ann, randomUUID())).toBeNull();
  });

  it('says nothing of a photo that is still looked at', async () => {
    const { ann, ben, id } = await pairOf('active');
    const photo = newId();
    await send(ann, id, { id: photo, status: 'processing' });
    expect(await remove(ben, photo)).toEqual({ ok: false, code: 'not_found' });
    expect(await remove(ann, photo)).toEqual({ ok: true });
    expect((await toldOf(db(), photo)).some((note) => 'u' in note && note.u === ben)).toBe(false);
    expect(await db().transaction((tx) => markMessageDelivered(tx, photo, null))).toEqual({
      delivered: false,
    });
  });

  it('is undone while its words are there', async () => {
    const { ann, id, first } = await pairOf('active');
    await remove(ann, first);
    expect(await db().transaction((tx) => restoreMessage(tx, first))).toEqual({ changed: true });
    expect(await stored(id)).toMatchObject({ preview: 'Hello' });
    await db().transaction((tx) => removeMessage(tx, first));
    await db().execute(sql`update messages set body = null where id = ${first}::uuid`);
    expect(await db().transaction((tx) => restoreMessage(tx, first))).toEqual({ changed: false });
  });
});

describe('a photo that is looked at first', () => {
  it('does not take the place of a newer message, and is seen by its sender alone until then', async () => {
    const { ann, ben, id } = await pairOf('active');
    const [photo, later] = [newId(), newId()];
    await send(ann, id, { id: photo, status: 'processing' });
    await send(ann, id, { id: later, body: 'Later' });
    expect(await wordsOf(id, ben)).toEqual(['Hello', 'Later']);
    expect(await wordsOf(id, ann)).toEqual(['Hello', null, 'Later']);
    expect(await db().transaction((tx) => markMessageDelivered(tx, photo, null))).toEqual({
      delivered: true,
    });
    expect(await stored(id)).toMatchObject({ lastId: later, preview: 'Later' });
    expect(await wordsOf(id, ben)).toEqual(['Hello', null, 'Later']);
    expect(await db().transaction((tx) => markMessageBlocked(tx, photo))).toEqual({
      changed: false,
    });
    expect((await loadLastMessageFacts(db(), [photo])).get(photo)).toMatchObject({
      hasMedia: true,
      removed: false,
      status: 'sent',
    });
  });

  it('is written with its file or not at all', async () => {
    const { ann, id } = await pairOf('active');
    const wrong = db().transaction((tx) =>
      insertMessage(tx, {
        id: newId(),
        conversationId: id,
        senderId: ann,
        body: null,
        uploadId: null,
        mediaKey: null,
        sharedType: null,
        sharedId: null,
        status: 'processing',
      }),
    );
    await expect(wrong).rejects.toThrow('does not match its status');
  });
});

describe('the lists', () => {
  const page = (list: typeof inboxPage, viewerId: string) =>
    list(db(), { viewerId, cursor: null, take: 10 });
  const ids = (rows: { id: string }[]) => rows.map(({ id }) => id);

  it('a request waits in a list of its own until it is accepted', async () => {
    const { ann, ben, id } = await pairOf('request');
    expect(ids(await page(inboxPage, ann))).toEqual([id]);
    expect(ids(await page(inboxPage, ben))).toEqual([]);
    expect(ids(await page(requestsPage, ben))).toEqual([id]);
    await accept(ben, id);
    expect(ids(await page(inboxPage, ben))).toEqual([id]);
    expect(ids(await page(requestsPage, ben))).toEqual([]);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 1, requests: 0 });
  });

  it('go on where the last page ended, newest first, whichever of the two one is', async () => {
    const ann = await user(db());
    const made: string[] = [];
    for (let n = 0; n < 5; n += 1) {
      const other = await user(db());
      await start(ann, other, 'active');
      made.unshift((await readPairId(db(), ann, other)) ?? '');
    }
    const first = await inboxPage(db(), { viewerId: ann, cursor: null, take: 2 });
    const last = first.at(-1);
    const next = await inboxPage(db(), {
      viewerId: ann,
      cursor: last === undefined ? null : { t: last.t, i: last.id },
      take: 10,
    });
    expect([...ids(first), ...ids(next)]).toEqual(made);
  });

  it('hold no conversation with somebody blocked, and none that was deleted until it moves', async () => {
    const { ann, ben, id } = await pairOf('active');
    expect(await clear(ben, id)).toEqual({ ok: true });
    expect(await page(inboxPage, ben)).toEqual([]);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 0 });
    expect(ids(await page(inboxPage, ann))).toEqual([id]);
    await send(ann, id, { body: 'Again' });
    expect(ids(await page(inboxPage, ben))).toEqual([id]);
    expect(await wordsOf(id, ben)).toEqual(['Again']);
    expect((await selectLastPreviews(db(), [id])).get(id)).toBe('Again');
    await block(ann, ben);
    expect(await page(inboxPage, ben)).toEqual([]);
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 0, requests: 0 });
  });

  it('a request that is deleted is declined, and a muted conversation still counts', async () => {
    const request = await pairOf('request');
    await clear(request.ben, request.id);
    expect(await stored(request.id)).toMatchObject({ status: 'declined' });
    const { ben, id } = await pairOf('active');
    await db().transaction((tx) =>
      setConversationMuted(tx, { viewerId: ben, conversationId: id, muted: true }),
    );
    expect(await countUnreadMessages(db(), ben)).toEqual({ messages: 1, requests: 0 });
    const row = await loadConversationForViewer(db(), {
      viewerId: ben,
      conversationId: id,
      forUpdate: false,
    });
    expect(row?.viewer.muted).toBe(true);
  });
});
