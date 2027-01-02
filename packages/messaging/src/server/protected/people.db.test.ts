import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DAY_MS, NOW, later, toldOf } from '../store/testing/world.ts';
import { chatPoints } from './people.ts';
import { noteAccountMoved, readPeople } from './queues.ts';
import { readEnvelopes, readQueueOfDevice } from './read.ts';
import { change, group, leavePackages, messageId, person, say, two } from './testing/chats.ts';
import { host, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { sessionsToWake } from './waking.ts';

const db = protectedDatabase();
const { noteRead, clearChat } = chatPoints(host);
const DONE = { ok: true };
const NOT_FOUND = { ok: false, code: 'not_found' };

const chatOf = (one: Phone, chat: string) =>
  readQueueOfDevice(db(), {
    accountId: one.account,
    deviceId: one.core.device.device,
    queueId: chat,
    sees: host.store.visibleTo,
  });
const reads = (one: Phone, chat: string, message: string) =>
  db().transaction((tx) =>
    noteRead(tx, { queueId: chat, accountId: one.account, message, now: NOW }),
  );
const clears = (one: Phone, chat: string, place: number) =>
  db().transaction((tx) =>
    clearChat(tx, { queueId: chat, accountId: one.account, place, now: NOW }),
  );
const toldAbout = async (chat: string, kind: string) =>
  (await toldOf(db(), chat)).filter((note) => 't' in note && (note.t as string) === kind);
const setStatus = (conversationId: string, status: string) =>
  db().execute(sql`update conversations set status = ${status} where id = ${conversationId}::uuid`);
const block = (by: Phone, other: Phone) =>
  db().execute(sql`insert into blocks values (${by.account}::uuid, ${other.account}::uuid)`);

async function textsFor(one: Phone, chat: string): Promise<[number, boolean, boolean][]> {
  const at = { accountId: one.account, deviceId: one.core.device.device };
  const { queues } = await readEnvelopes(db(), { ...at, queues: [{ chat, after: 0 }] });
  return (queues[0]?.envelopes ?? [])
    .filter(({ kind }) => kind === 'text')
    .map(({ place, message, bytes }) => [place, message !== null, bytes !== null]);
}

describe('how far somebody has read', () => {
  it('only moves on, and is told to the other one and to the own devices', async () => {
    const { ann, ben, chat } = await two(db());
    const [first, second] = [messageId(later(-2_000)), messageId(later(-1_000))];
    expect(await reads(ben, chat, second)).toEqual(DONE);
    expect(await reads(ben, chat, first)).toEqual(DONE);
    expect(await reads(ben, chat, second)).toEqual(DONE);
    expect(await chatOf(ben, chat)).toMatchObject({ read: second, otherRead: null });
    expect(await chatOf(ann, chat)).toMatchObject({ read: null, otherRead: second });
    expect(await toldAbout(chat, 'chat_read')).toEqual([
      { t: 'chat_read', q: chat, m: second, u: ben.account, o: true },
      { t: 'chat_read', q: chat, m: second, u: ann.account, o: false },
    ]);
  });

  it('may be an old message, but none that is still to come', async () => {
    const { ben, chat } = await two(db());
    expect(await reads(ben, chat, messageId(later(-400 * DAY_MS)))).toEqual(DONE);
    for (const message of [messageId(later(DAY_MS)), randomUUID()]) {
      expect(await reads(ben, chat, message)).toEqual({ ok: false, code: 'id_out_of_window' });
    }
  });

  it('is not noted of a request, and not shown of one', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    expect(await reads(ben, chat, messageId())).toEqual(DONE);
    expect(await chatOf(ben, chat)).toMatchObject({ read: null });
    await setStatus(conversationId, 'active');
    const read = messageId();
    await reads(ben, chat, read);
    expect(await chatOf(ann, chat)).toMatchObject({ otherRead: read });
    await setStatus(conversationId, 'request');
    expect(await chatOf(ann, chat)).toMatchObject({ otherRead: null });
    expect(await toldAbout(chat, 'chat_read')).toHaveLength(2);
  });

  it.each(['who has read', 'who would see it'])(
    'is hidden once %s blocked the other',
    async (who) => {
      const { ann, ben, chat } = await two(db());
      await reads(ben, chat, messageId(later(-1_000)));
      await (who === 'who has read' ? block(ben, ann) : block(ann, ben));
      // The whole chat is hidden from both, and comes back without a word about it.
      for (const one of [ann, ben]) {
        expect(await chatOf(one, chat)).toBeNull();
      }
      expect(await reads(ben, chat, messageId())).toEqual(NOT_FOUND);
    },
  );

  it('is for chats of two, and for who is in them', async () => {
    const { ann, ben, chat } = await two(db());
    const stranger = await person(db());
    const talk = await group(db(), [ann, ben]);
    expect(await reads(stranger, chat, messageId())).toEqual(NOT_FOUND);
    expect(await reads(ann, talk.chat, messageId())).toEqual(NOT_FOUND);
    expect(await reads(ann, randomUUID(), messageId())).toEqual(NOT_FOUND);
    expect(await clears(stranger, chat, 1)).toEqual(NOT_FOUND);
    expect(await clears(ann, talk.chat, 1)).toEqual(NOT_FOUND);
    expect(await chatOf(ann, talk.chat)).toMatchObject({ person: null, isCleared: false });
  });
});

describe('a chat that somebody deleted', () => {
  it('gives that person no text of before, and stands in no list until a new one', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    expect(await clears(ben, chat, 3)).toEqual(DONE);
    expect(await chatOf(ben, chat)).toMatchObject({ cleared: 3, isCleared: true });
    expect(await textsFor(ben, chat)).toEqual([
      [2, false, false],
      [3, false, false],
    ]);
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
    // The other one keeps everything, and is told nothing.
    expect(await chatOf(ann, chat)).toMatchObject({ cleared: 0, isCleared: false });
    expect(await textsFor(ann, chat)).toEqual([
      [2, true, true],
      [3, true, true],
    ]);
    expect(await toldAbout(chat, 'chat_cleared')).toEqual([
      { t: 'chat_cleared', u: ben.account, q: chat, h: 3 },
    ]);
    // A change is not a text.
    await change(db(), chat, ann);
    expect(await chatOf(ben, chat)).toMatchObject({ isCleared: true });
    await say(db(), chat, ann);
    expect(await chatOf(ben, chat)).toMatchObject({ cleared: 3, isCleared: false });
    expect((await textsFor(ben, chat)).at(-1)).toEqual([5, true, true]);
    expect(await sessionsToWake(db(), ben.account)).toEqual([ben.session]);
  });

  it('is deleted up to what was seen, never back and never beyond the last place', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    await clears(ben, chat, 2);
    expect(await chatOf(ben, chat)).toMatchObject({ cleared: 2, isCleared: false });
    await clears(ben, chat, 1);
    expect(await chatOf(ben, chat)).toMatchObject({ cleared: 2 });
    await clears(ben, chat, 99);
    expect(await chatOf(ben, chat)).toMatchObject({ cleared: 3, isCleared: true });
    expect(await toldAbout(chat, 'chat_cleared')).toHaveLength(2);
  });

  it('declines a request that waits for this person, and says nothing to who asked', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    expect(await clears(ben, chat, 1)).toEqual(DONE);
    // At the time of who asks, which may be another than that of the database.
    const [row] = await db().execute<{ isThen: boolean }>(
      sql`select declined_at = ${NOW.toISOString()}::timestamptz as "isThen" from conversations
          where id = ${conversationId}::uuid`,
      'objects',
    );
    expect(row).toEqual({ isThen: true });
    expect(await chatOf(ben, chat)).toBeNull();
    expect(await chatOf(ann, chat)).toMatchObject({ isCleared: false, isRequest: false });
  });

  it('can be of somebody who is blocked', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await block(ben, ann);
    expect(await clears(ben, chat, 2)).toEqual(DONE);
    expect(await chatOf(ben, chat)).toBeNull();
    await db().execute(sql`delete from blocks where blocker_id = ${ben.account}::uuid`);
    expect(await chatOf(ben, chat)).toMatchObject({ isCleared: true });
  });
});

describe('a person in a chat', () => {
  it('is named to a device that is not in it yet', async () => {
    const { ann, ben, chat } = await two(db());
    expect(await chatOf(ben, chat)).toMatchObject({ isInside: true, person: ann.account });
    const [other] = await db().execute<{ id: string }>(
      sql`insert into chat_devices (id, account_id, device_class, signature_key)
          values (gen_random_uuid(), ${ben.account}::uuid, 'web', '\\x01') returning id`,
      'objects',
    );
    await db().transaction((tx) => noteAccountMoved(tx, ben.account));
    const seen = await readQueueOfDevice(db(), {
      accountId: ben.account,
      deviceId: other?.id ?? '',
      queueId: chat,
      sees: host.store.visibleTo,
    });
    expect(seen).toMatchObject({ isInside: false, person: ann.account });
  });

  it.each([
    ['active', null, 'started afresh', 0],
    ['active', null, 'came back', 1],
    ['active', null, 'came back long ago', 0],
    ['active', null, 'was linked', 0],
    ['request', null, 'came back', 0],
    ['active', 'who is told', 'came back', 0],
    ['active', 'who has the device', 'came back', 0],
  ] as const)(
    'hears of a device of the other one (%s, blocked by: %s, %s: %i)',
    async (status, blocker, how, times) => {
      const { ann, ben } = await two(db(), status);
      if (blocker !== null) await (blocker === 'who is told' ? block(ben, ann) : block(ann, ben));
      const told = async () =>
        (await toldOf(db(), ben.account)).filter(
          (note) => 't' in note && (note.t as string) === 'chat_devices',
        );
      const before = (await told()).length;
      const leavesFirst = async (): Promise<void> => {
        await db().execute(
          sql`delete from chat_key_packages where device_id = ${ann.core.device.device}::uuid`,
        );
        await leavePackages(db(), ann);
      };
      const hours = how === 'came back' ? 0 : 25;
      const isBack = how.startsWith('came back');
      if (how !== 'started afresh') {
        await db().execute(
          sql`update chat_identities set list_number = 2,
                returned_id = ${isBack ? ann.core.device.device : null}::uuid,
                returned_at = ${isBack ? new Date(NOW.getTime() - hours * 3_600_000).toISOString() : null}::timestamptz
              where account_id = ${ann.account}::uuid`,
        );
      }
      await leavesFirst();
      const all = await told();
      expect(all.length - before).toBe(times);
      // It names nobody but the one who is told. New keys of the same device are no news to others.
      if (times > 0) expect(all.at(-1)).toEqual({ t: 'chat_devices', u: ben.account });
      await leavePackages(db(), ann);
      expect((await told()).length - before).toBe(times);
    },
  );

  it('comes with the identity whose list it is', async () => {
    const { ann, ben, chat } = await two(db());
    const rows = await db().execute<{ account: string; identity: string }>(
      sql`select account_id as account, encode(identity, 'hex') as identity from chat_identities
          where account_id in (${ann.account}::uuid, ${ben.account}::uuid) and state = 'current'
          order by account_id`,
      'objects',
    );
    const people = (await readPeople(db(), chat, null))?.people ?? [];
    expect(people.map(({ account, identity }) => ({ account, identity }))).toEqual([...rows]);
  });
});
