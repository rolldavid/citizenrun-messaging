import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { fakeHash } from '../../protected/testing/fake-core.ts';
import { directWrites } from '../store/direct-writes.ts';
import { DAY_MS, NOW, later } from '../store/testing/world.ts';
import { dropExpired, dropLeftCursors, endEnvelopes } from './ending.ts';
import { noteAccountMoved, readQueue } from './queues.ts';
import { noteFetched, readEnvelopes, readInvitation, removeText } from './read.ts';
import { issueProofValue } from './sessions.ts';
import {
  TOKEN,
  change,
  firstText,
  group,
  leavePackages,
  person,
  ref,
  say,
  start,
  textOf,
  toPerson,
  two,
  send,
} from './testing/chats.ts';
import { host, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { peopleAmong, peopleShared, peopleToWake, sessionsToWake } from './waking.ts';

const db = protectedDatabase();
const { acceptConversation, declineConversation } = directWrites(host.store);

const fetched = (one: Phone, chat: string, place: number) =>
  db().transaction((tx) =>
    noteFetched(tx, { deviceId: one.core.device.device, queues: [{ chat, place }] }),
  );
const read = (one: Phone, chat: string, after = 0) =>
  readEnvelopes(db(), {
    accountId: one.account,
    deviceId: one.core.device.device,
    queues: [{ chat, after }],
  });

/** Goes through all chats, a few at a time, as a job does. */
async function sweep(now = NOW): Promise<number> {
  let [ended, after]: [number, string | null] = [0, null];
  do {
    const from: string | null = after;
    const done: Awaited<ReturnType<typeof endEnvelopes>> = await db().transaction((tx) =>
      endEnvelopes(tx, { now, after: from, chats: 3 }),
    );
    ended += done.ended;
    after = done.next;
  } while (after !== null);
  return ended;
}

const drop = (now: Date) => db().transaction((tx) => dropExpired(tx, { now, limit: 1_000 }));

const setStatus = (one: Phone, status: string) =>
  db().transaction(async (tx) => {
    await tx.execute(sql`update users set status = ${status} where id = ${one.account}::uuid`);
    await noteAccountMoved(tx, one.account);
  });

describe('an envelope', () => {
  it('ends when the last device has fetched it, and the places go on', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    await sweep();
    // Whoever is in a new chat has its start already, so that place ends at once.
    expect((await read(ben, chat, 1)).queues[0]).toMatchObject({
      ended: 1,
      lostChange: false,
      envelopes: [{ place: 2 }, { place: 3 }],
    });
    await fetched(ann, chat, 3);
    await fetched(ben, chat, 2);
    await sweep();
    const [left] = (await read(ben, chat, 2)).queues;
    expect(left).toMatchObject({ head: 3, ended: 2, lostChange: false });
    expect(left?.envelopes.map(({ place }) => place)).toEqual([3]);
    // To a device that has read less than that, a start or a change is lost.
    expect((await read(ben, chat)).queues[0]).toMatchObject({ ended: 2, lostChange: true });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true, place: 4 });
  });

  it('that nobody fetches ends after sixty days', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await sweep(later(59 * DAY_MS));
    expect((await read(ben, chat, 1)).queues[0]?.envelopes).toHaveLength(1);
    await sweep(later(61 * DAY_MS));
    expect((await read(ben, chat)).queues[0]).toMatchObject({ envelopes: [], ended: 2 });
  });

  it('of a request stays while it is not answered, for its texts are counted', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    const { head } = (await readQueue(db(), chat)) ?? { head: 0 };
    await fetched(ann, chat, head);
    await fetched(ben, chat, head);
    await sweep();
    expect((await readQueue(db(), chat))?.ended).toBe(0);
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    expect(await say(db(), chat, ann)).toEqual({ ok: false, code: 'awaiting_reply' });
    await db().transaction((tx) =>
      acceptConversation(tx, { viewerId: ben.account, conversationId }),
    );
    await sweep();
    expect((await readQueue(db(), chat))?.ended).toBe(head);
  });

  it('waits for somebody who is suspended, and not for who is gone', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    await setStatus(cat, 'suspended');
    await say(db(), chat, ben);
    await say(db(), chat, ben);
    await fetched(ann, chat, 3);
    await fetched(ben, chat, 3);
    await sweep();
    expect((await readQueue(db(), chat))?.ended).toBe(1);
    await db().execute(sql`delete from users where id = ${cat.account}::uuid`);
    await sweep();
    expect((await readQueue(db(), chat))?.ended).toBe(3);
  });
});

describe('what has run out', () => {
  it('goes: values to sign, packages, pairings and invitations', async () => {
    const { ann, ben, chat } = await two(db());
    await leavePackages(db(), ann);
    const session = randomUUID();
    await db().transaction((tx) =>
      issueProofValue(tx, { accountId: ann.account, sessionId: session, now: NOW }),
    );
    await db().execute(
      sql`insert into chat_pairings (id, account_id, session_id, offer, expires_at)
          values (${randomUUID()}::uuid, ${ann.account}::uuid, ${session}::uuid, '\\x01',
                  ${later(600_000).toISOString()}::timestamptz)`,
    );
    const invitation = () =>
      readInvitation(db(), {
        accountId: ben.account,
        deviceId: ben.core.device.device,
        queueId: chat,
        place: 1,
      });
    const kept = async () => {
      const [row] = await db().execute<Record<string, number>>(
        sql`select (select count(*)::int from chat_device_proofs where account_id = u.id) as proofs,
                   (select count(*)::int from chat_pairings where account_id = u.id) as pairings,
                   (select count(*)::int from chat_key_packages p join chat_devices d
                      on d.id = p.device_id where d.account_id = u.id) as packages
            from users u where u.id = ${ann.account}::uuid`,
        'objects',
      );
      return row;
    };
    const before = await kept();
    expect(before).toMatchObject({ proofs: 1, pairings: 1 });
    await drop(NOW);
    expect(await kept()).toEqual(before);
    await drop(later(59 * DAY_MS));
    expect(await kept()).toMatchObject({ proofs: 0, pairings: 0, packages: before?.['packages'] });
    expect(await invitation()).not.toBeNull();
    await drop(later(90 * DAY_MS));
    expect(await kept()).toMatchObject({ packages: 0 });
    expect(await invitation()).toBeNull();
  });

  it('goes: a request that nobody answered for thirty days, after which it can be asked again', async () => {
    const { ann, ben, chat } = await two(db(), 'request');
    const active = await two(db());
    await drop(later(29 * DAY_MS));
    expect(await readQueue(db(), chat)).not.toBeNull();
    await drop(later(31 * DAY_MS));
    expect(await readQueue(db(), chat)).toBeNull();
    expect(await readQueue(db(), active.chat)).not.toBeNull();
    await leavePackages(db(), ben);
    const again = await start(db(), ann, toPerson(ben, 'request'), [ben], { text: firstText() });
    expect(again).toMatchObject({ ok: true });
  });

  it('goes with its conversation at the same time whether it was declined or not', async () => {
    const [waits, declined] = [await two(db(), 'request'), await two(db(), 'request')];
    await db().transaction((tx) =>
      declineConversation(tx, {
        viewerId: declined.ben.account,
        conversationId: declined.conversationId,
      }),
    );
    const left = async () => {
      const rows = await db().execute<{ id: string }>(
        sql`select c.id from conversations c where c.id in (${waits.conversationId}::uuid,
                                                           ${declined.conversationId}::uuid)`,
        'objects',
      );
      const queues = [await readQueue(db(), waits.chat), await readQueue(db(), declined.chat)];
      return { conversations: rows.length, ended: queues.map((queue) => queue?.ended) };
    };
    for (const { ann, ben, chat } of [waits, declined]) {
      const { head } = (await readQueue(db(), chat)) ?? { head: 0 };
      await fetched(ann, chat, head);
      await fetched(ben, chat, head);
    }
    await sweep();
    await drop(later(29 * DAY_MS));
    expect(await left()).toEqual({ conversations: 2, ended: [0, 0] });
    await drop(later(31 * DAY_MS));
    expect(await left()).toEqual({ conversations: 0, ended: [undefined, undefined] });
  });

  it('leaves the conversation of a request that holds a readable message of before', async () => {
    const { ann, chat, conversationId } = await two(db(), 'request');
    await db().execute(
      sql`insert into messages (id, conversation_id, sender_id, body, status)
          values (${randomUUID()}::uuid, ${conversationId}::uuid, ${ann.account}::uuid, 'Hi', 'sent')`,
    );
    await drop(later(31 * DAY_MS));
    expect(await readQueue(db(), chat)).toBeNull();
    const rows = await db().execute(
      sql`select 1 from messages where conversation_id = ${conversationId}::uuid`,
      'objects',
    );
    expect(rows).toHaveLength(1);
  });

  it('goes: the place of a device that is no more, once its keys are out', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    const places = async () => {
      const [row] = await db().execute<{ n: number }>(
        sql`select count(*)::int as n from chat_cursors where queue_id = ${chat}::uuid`,
        'objects',
      );
      return row?.n;
    };
    const tidy = () => db().transaction((tx) => dropLeftCursors(tx, 1_000));
    await db().execute(sql`delete from users where id = ${cat.account}::uuid`);
    await tidy();
    expect(await places()).toBe(3);
    await change(db(), chat, ann, { remove: [ref(cat)] });
    await tidy();
    expect(await places()).toBe(2);
  });
});

describe('waking', () => {
  const wakes = (chat: string, from: Phone) =>
    db().transaction((tx) => peopleToWake(tx, { queueId: chat, from: from.account }));
  const mute = (conversationId: string, one: Phone, isMuted: boolean) =>
    db().execute(
      sql`update conversation_members set muted = ${isMuted}
          where conversation_id = ${conversationId}::uuid and user_id = ${one.account}::uuid`,
    );

  it('is for all but the author and those who muted the chat', async () => {
    const { ann, ben, chat, conversationId } = await two(db());
    expect(await wakes(chat, ann)).toEqual([ben.account]);
    await mute(conversationId, ben, true);
    expect(await wakes(chat, ann)).toEqual([]);
  });

  it('reaches the devices for which a text still waits', async () => {
    const { ann, ben, chat, conversationId } = await two(db());
    // A change is nothing to wake somebody for.
    await change(db(), chat, ann);
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
    await say(db(), chat, ann);
    expect(await sessionsToWake(db(), ben.account)).toEqual([ben.session]);
    await mute(conversationId, ben, true);
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
    await mute(conversationId, ben, false);
    await fetched(ben, chat, 3);
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
  });

  it('is not for a text that was taken away, nor for a request', async () => {
    const { ann, ben, chat } = await two(db());
    const text = await textOf(db(), chat, ann);
    await send(db(), chat, ann, text);
    await db().transaction((tx) =>
      removeText(tx, {
        accountId: ann.account,
        deviceId: ann.core.device.device,
        queueId: chat,
        message: text.message,
        tokenHash: fakeHash(TOKEN.join()),
      }),
    );
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
    const asked = await two(db(), 'request');
    expect(await sessionsToWake(db(), asked.ben.account)).toEqual([]);
  });

  it('knows who shares a chat with whom', async () => {
    const sees = host.store.visibleTo;
    const { ann, ben, chat } = await two(db());
    const { account: stranger } = await person(db());
    const people = [ann.account, ben.account, stranger];
    expect(await peopleShared(db(), { accountId: ann.account, people, sees })).toEqual(
      new Set([ann.account, ben.account]),
    );
    expect((await peopleAmong(db(), { queueId: chat, people })).sort()).toEqual(
      [ann.account, ben.account].sort(),
    );
    expect(await peopleShared(db(), { accountId: stranger, people, sees })).toEqual(new Set());
    await db().execute(
      sql`insert into blocks (blocker_id, blocked_id)
          values (${ben.account}::uuid, ${ann.account}::uuid)`,
    );
    for (const { account } of [ann, ben]) {
      expect(await peopleShared(db(), { accountId: account, people, sees })).toEqual(new Set());
    }
  });
});
