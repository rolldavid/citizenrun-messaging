import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { fakeHash } from '../../protected/testing/fake-core.ts';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import { directWrites } from '../store/direct-writes.ts';
import { DAY_MS, NOW, later, toldOf } from '../store/testing/world.ts';
import { deviceLists } from './devices.ts';
import { dropExpired } from './ending.ts';
import { noteAccountMoved, noteRoomMoved, readPeople, readQueue } from './queues.ts';
import {
  noteFetched,
  noteInvitationTaken,
  readEnvelopes,
  readInvitation,
  readMessagePlace,
  readQueueOfDevice,
  readQueues,
  removeText,
} from './read.ts';
import {
  TOKEN,
  change,
  changeOf,
  firstText,
  group,
  invitationFor,
  joinRoom,
  leavePackages,
  messageId,
  person,
  put,
  ref,
  rosterFor,
  say,
  send,
  start,
  textOf,
  toPerson,
  tree,
  two,
  writes,
} from './testing/chats.ts';
import { SECONDS, deviceOf, firstPhone, host, phone, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { dropPieces, storePieces, treePieces } from './trees.ts';
import { ChatRaceError, ChatRefusedError } from './write.ts';
import type { InvitationIn } from './write.ts';

const db = protectedDatabase();
const { addEntry } = deviceLists(host);
const { acceptConversation, declineConversation } = directWrites(host.store);

const at = (one: Phone) => ({ accountId: one.account, deviceId: one.core.device.device });
const no = (code: string) => ({ ok: false, code });

const listOf = async (one: Phone) => {
  const { queues } = await readQueues(db(), {
    ...at(one),
    after: null,
    sees: host.store.visibleTo,
  });
  // One asked for alone is the same, and nobody else gets it.
  for (const queue of queues) {
    expect(
      await readQueueOfDevice(db(), { ...at(one), queueId: queue.id, sees: host.store.visibleTo }),
    ).toEqual(queue);
  }
  expect(
    await readQueueOfDevice(db(), {
      ...at(one),
      queueId: randomUUID(),
      sees: host.store.visibleTo,
    }),
  ).toBeNull();
  return queues;
};

/** The places that wait for a device, each with whether it has bytes. */
async function waitingFor(one: Phone, chat: string, after = 0): Promise<string[]> {
  const { queues } = await readEnvelopes(db(), { ...at(one), queues: [{ chat, after }] });
  return (queues[0]?.envelopes ?? []).map(
    ({ place, kind, bytes }) => `${String(place)} ${kind}${bytes === null ? '' : ' bytes'}`,
  );
}

/** The same account with a second device. How it comes onto the list has tests of its own. */
async function secondPhone(one: Phone): Promise<Phone> {
  const other = await phone(one.account, 'web');
  const code = await other.core.link.show(SECONDS);
  await one.core.link.read(code.text, code.offer, SECONDS);
  await one.core.chats.start({
    chat: randomUUID(),
    kind: 'own',
    period: 1,
    roster: [{ account: one.account, role: 'owner' }],
    packages: [],
    previousPlace: null,
    now: SECONDS,
  });
  const { entry } = await one.core.link.approve(code.request, SECONDS);
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      sessionId: one.session,
      entry,
      expected: 1,
      letIn: { request: code.request, sessionId: other.session },
      now: NOW,
    }),
  );
  expect(added).toMatchObject({ ok: true });
  await one.core.lists.accepted(entry);
  return other;
}

/** Takes a device off the list, as another one of the same account. */
async function takeOff(by: Phone, device: Phone, expected: number): Promise<void> {
  const { entry } = await by.core.lists.remove(device.core.device.device, SECONDS);
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: by.account,
      sessionId: by.session,
      entry,
      expected,
      now: NOW,
    }),
  );
  expect(added).toMatchObject({ ok: true });
}

async function setStatus(one: Phone, status: string): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.execute(sql`update users set status = ${status} where id = ${one.account}::uuid`);
    await noteAccountMoved(tx, one.account);
  });
}

async function leaveRoom(room: string, one: Phone): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`update room_members set status = 'left', ended_at = ${NOW.toISOString()}::timestamptz
          where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
    );
    await noteRoomMoved(tx, room);
  });
}

const block = (one: Phone, other: Phone) =>
  db().execute(
    sql`insert into blocks (blocker_id, blocked_id)
        values (${one.account}::uuid, ${other.account}::uuid)`,
  );

const close = (part: string) =>
  db().execute(sql`insert into test_switches (key, enabled) values (${part}, false)
                   on conflict (key) do update set enabled = false`);
const open = (part: string) =>
  db().execute(sql`update test_switches set enabled = true where key = ${part}`);

describe('a chat of two people', () => {
  it('begins with the epoch of a new group, and no other', async () => {
    const [ann, ben] = [await person(db()), await person(db())];
    for (const epoch of [0, 2, 2 ** 31 - 1, Number.MAX_SAFE_INTEGER]) {
      expect(await start(db(), ann, toPerson(ben), [ben], { epoch })).toEqual(no('epoch_over'));
    }
    expect(await start(db(), ann, { kind: 'own' }, [], { epoch: 1 })).toEqual(no('epoch_over'));
    expect(await start(db(), ann, toPerson(ben), [ben])).toMatchObject({ ok: true });
  });

  it('begins with a place without bytes and lets the other device in with an invitation', async () => {
    const { ann, ben, chat } = await two(db());
    expect(await listOf(ann)).toMatchObject([
      { id: chat, kind: 'dm', period: 1, epoch: 1, head: 1, isInside: true, invitedAt: null },
    ]);
    expect(await listOf(ben)).toMatchObject([
      { id: chat, isInside: true, invitedAt: 1, isRequest: false, fetched: 1 },
    ]);
    expect(await waitingFor(ben, chat)).toEqual(['1 start']);
  });

  it('carries texts in one order to both, and says so without a name', async () => {
    const { ann, ben, chat } = await two(db());
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true, place: 2 });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true, place: 3 });
    for (const one of [ann, ben]) {
      expect(await waitingFor(one, chat, 1)).toEqual(['2 text bytes', '3 text bytes']);
    }
    const told = await toldOf(db(), chat);
    expect(told.at(-2)).toEqual({
      t: 'chat_queue',
      q: chat,
      h: 3,
      u: [ann.account, ben.account].sort(),
    });
    expect(told.at(-1)).toEqual({
      woken: { queueId: chat, kind: 'dm', place: 3 },
      but: ben.account,
    });
  });

  it('keeps nothing that says who sent a text', async () => {
    const { ann, chat } = await two(db());
    await say(db(), chat, ann);
    const [row] = await db().execute(
      sql`select to_jsonb(e) - 'bytes' as stored from chat_envelopes e
          where queue_id = ${chat}::uuid and kind = 'text'`,
      'objects',
    );
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(ann.account);
    expect(stored).not.toContain(ann.core.device.device);
    expect(stored).not.toContain(ann.session);
  });

  it('answers a start that came twice as before, and nobody else', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const chat = randomUUID();
    const first = await start(db(), ann, toPerson(ben), [ben], { chat, text: firstText() });
    expect(first).toMatchObject({ ok: true, queue: { id: chat, head: 2 } });
    expect(await start(db(), ann, toPerson(ben), [ben], { chat })).toEqual(first);
    expect(await start(db(), cat, toPerson(ben), [ben], { chat })).toEqual(no('not_found'));
  });

  it('is made once when both begin it at the same moment', async () => {
    const [ann, ben] = [await person(db()), await person(db())];
    const answers = await Promise.all([
      start(db(), ann, toPerson(ben), [ben]),
      start(db(), ben, toPerson(ann), [ann]),
    ]);
    const ids = answers.map((answer) => ('queue' in answer ? answer.queue.id : null));
    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.code)).sort()).toEqual([
      'exists',
      'ok',
    ]);
    expect(ids[0]).toBe(ids[1]);
  });

  it('is not begun with somebody who has no device in it, and nothing of it stays', async () => {
    const [ann, ben] = [await person(db()), await person(db())];
    await expect(start(db(), ann, toPerson(ben), [])).rejects.toThrow(ChatRefusedError);
    expect(await listOf(ann)).toEqual([]);
    expect(await listOf(ben)).toEqual([]);
  });

  it('is refused as a whole when a piece of the tree is not there', async () => {
    const [ann, ben] = [await person(db()), await person(db())];
    const missing = fakeHash('never sent');
    const invitation = {
      welcome: new Uint8Array([1]),
      roster: new Uint8Array([1]),
      tree: [...(await tree(db())), missing],
      devices: [{ ...ref(ben), secrets: new Uint8Array([1]) }],
    };
    const begun = start(db(), ann, toPerson(ben), [], { epoch: 1, invitation });
    await expect(begun).rejects.toMatchObject({
      refusal: { ok: false, code: 'tree_missing', missing: [missing] },
    });
    expect(await listOf(ann)).toEqual([]);
  });

  it('is closed by a block, and a text that was there already is answered as before', async () => {
    const { ann, ben, chat } = await two(db());
    const text = await textOf(db(), chat, ann);
    const stored = await send(db(), chat, ann, text);
    await block(ben, ann);
    expect(await send(db(), chat, ann, text)).toEqual(stored);
    expect(await say(db(), chat, ann)).toEqual(no('not_found'));
    expect(await say(db(), chat, ben)).toEqual(no('not_found'));
    expect(await change(db(), chat, ann)).toEqual(no('not_found'));
  });

  it('is nobody else’s', async () => {
    const { ann, chat } = await two(db());
    const cat = await person(db());
    const text = await textOf(db(), chat, ann);
    await send(db(), chat, ann, text);
    expect(await send(db(), chat, cat, text)).toEqual(no('not_found'));
    expect(await say(db(), chat, cat)).toEqual(no('not_found'));
    expect(await change(db(), chat, cat)).toEqual(no('not_found'));
    expect(await waitingFor(cat, chat)).toEqual([]);
    expect(await listOf(cat)).toEqual([]);
    expect(await readMessagePlace(db(), { accountId: cat.account, message: text.message })).toBe(
      null,
    );
    expect(await readMessagePlace(db(), { accountId: ann.account, message: text.message })).toBe(2);
  });
});

describe('a text', () => {
  it('is refused when its device has missed something, and says what', async () => {
    const { ann, chat } = await two(db());
    await say(db(), chat, ann);
    const refused = async (wrong: Parameters<typeof textOf>[3]) =>
      send(db(), chat, ann, await textOf(db(), chat, ann, wrong));
    expect(await refused({ period: 2 })).toEqual(no('period_over'));
    expect(await refused({ epoch: 0 })).toEqual(no('epoch_over'));
    expect(await refused({ sendNumber: 1 })).toEqual(no('state_old'));
    expect(await refused({ lists: 99 })).toEqual(no('list_changed'));
    expect(await refused({ message: messageId(later(-2 * DAY_MS)) })).toEqual(
      no('id_out_of_window'),
    );
    expect(await refused({ envelope: new Uint8Array(32 * 1024 + 1) })).toEqual(no('too_large'));
    expect(await refused({ files: [randomUUID()] })).toEqual(no('file_missing'));
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true, place: 3 });
  });

  it('that comes twice, one after the other or at once, has one place', async () => {
    const { ann, chat } = await two(db());
    const text = await textOf(db(), chat, ann);
    const answers = await Promise.all([1, 2, 3].map(() => send(db(), chat, ann, text)));
    expect(answers.map((answer) => (answer.ok ? answer.place : answer.code))).toEqual([2, 2, 2]);
    expect((await readQueue(db(), chat))?.head).toBe(2);
  });

  it('of many who write at once gets a place of its own', async () => {
    const { ann, ben, chat } = await two(db());
    const texts = [await textOf(db(), chat, ann), await textOf(db(), chat, ben)] as const;
    const answers = await Promise.all([
      send(db(), chat, ann, texts[0]),
      send(db(), chat, ben, texts[1]),
    ]);
    expect(answers.map((answer) => (answer.ok ? answer.place : 0)).sort()).toEqual([2, 3]);
  });

  it('waits while the switch is off', async () => {
    const { ann, chat } = await two(db());
    await close('protected_send_open');
    try {
      expect(await say(db(), chat, ann)).toEqual(no('protected_paused'));
      // Somebody who may not write can still be rid of a lost device.
      expect(await change(db(), chat, ann)).toMatchObject({ ok: true });
    } finally {
      await open('protected_send_open');
    }
    await close('protected_changes_open');
    try {
      expect(await change(db(), chat, ann)).toEqual(no('protected_paused'));
    } finally {
      await open('protected_changes_open');
    }
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
  });

  it('is taken away by whoever has its token, and the answer never tells', async () => {
    const { ann, ben, chat } = await two(db());
    const text = await textOf(db(), chat, ann);
    await send(db(), chat, ann, text);
    const remove = (tokenHash: string) =>
      db().transaction((tx) =>
        removeText(tx, { ...at(ann), queueId: chat, message: text.message, tokenHash }),
      );
    await remove(fakeHash('another token'));
    expect(await waitingFor(ben, chat, 1)).toEqual(['2 text bytes']);
    await remove(fakeHash(TOKEN.join()));
    expect(await waitingFor(ben, chat, 1)).toEqual(['2 text']);
  });
});

describe('a request', () => {
  const act = async (one: Phone, conversationId: string, what: 'accept' | 'decline') =>
    db().transaction((tx) =>
      (what === 'accept' ? acceptConversation : declineConversation)(tx, {
        viewerId: one.account,
        conversationId,
      }),
    );

  it('holds three texts, and nothing from the other side before it is accepted', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    expect(await listOf(ben)).toMatchObject([{ id: chat, isRequest: true, invitedAt: 1 }]);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await say(db(), chat, ben)).toEqual(no('request_not_accepted'));
    expect(await change(db(), chat, ben)).toEqual(no('request_not_accepted'));
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await say(db(), chat, ann)).toEqual(no('awaiting_reply'));
    expect((await toldOf(db(), chat)).filter((note) => 'woken' in note)).toEqual([]);
    await act(ben, conversationId, 'accept');
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await listOf(ben)).toMatchObject([{ isRequest: false }]);
  });

  it('that was declined is gone for one, who may begin a new chat at once', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    await act(ben, conversationId, 'decline');
    expect(await listOf(ben)).toEqual([]);
    expect(await waitingFor(ben, chat)).toEqual([]);
    expect(await say(db(), chat, ben)).toEqual(no('not_found'));
    const anew = await start(db(), ben, toPerson(ann), [ann]);
    expect(anew).toMatchObject({ ok: true });
    expect(await readQueue(db(), chat)).toBeNull();
    expect(await listOf(ann)).toHaveLength(1);
  });

  it('that was declined looks to who asked like one that waits, whatever they try', async () => {
    const asked = async () => {
      const pair = await two(db(), 'request');
      return { ...pair, tries: async () => triesOf(pair) };
    };
    const triesOf = async ({ ann, ben, chat }: Awaited<ReturnType<typeof two>>) => {
      await leavePackages(db(), ben);
      const again = () => start(db(), ann, toPerson(ben, 'request'), [ben], { text: firstText() });
      const said = [
        await say(db(), chat, ann),
        await change(db(), chat, ann),
        await say(db(), chat, ann),
        await say(db(), chat, ann),
        await again(),
        await start(db(), ann, { ...toPerson(ben), mode: 'not_allowed' } as never, [ben]),
      ].map((answer) => (answer.ok ? 'ok' : answer.code));
      const [seen] = await listOf(ann);
      const shown = { ...seen, id: '', conversationId: '', person: '' };
      return { said, shown };
    };
    const [waits, declined] = [await asked(), await asked()];
    await act(declined.ben, declined.conversationId, 'decline');
    const answer = await waits.tries();
    expect(await declined.tries()).toEqual(answer);
    expect(answer.said).toEqual(['ok', 'ok', 'ok', 'awaiting_reply', 'exists', 'awaiting_reply']);
    // Whoever declined hears nothing of all that.
    const { ann, ben, chat } = declined;
    expect((await toldOf(db(), chat)).at(-1)).toMatchObject({ u: [ann.account] });
    expect(await listOf(ben)).toEqual([]);
  });

  describe('that was declined, when both begin another at the same moment', () => {
    type Tx = Parameters<Parameters<ReturnType<typeof db>['transaction']>[0]>[0];
    const begins = async (one: Phone, other: Phone) => {
      const input = {
        chat: randomUUID(),
        of: toPerson(other, 'request'),
        device: await deviceOf(db(), one),
        start: {
          ...{ period: 1, epoch: 1, previousPlace: null, text: firstText() },
          ...{ invitation: await invitationFor(db(), [other]), roster: null },
        },
        now: later(DAY_MS),
      };
      return { chat: input.chat, run: (tx: Tx) => writes.startChat(tx, input) };
    };
    /** `first` has done its work and is not over. `second` waits for it at a lock; then both go on. */
    async function inOrder<A, B>(
      first: (tx: Tx) => Promise<A>,
      second: (tx: Tx) => Promise<B>,
    ): Promise<[A, B]> {
      let end = () => {};
      const over = new Promise<void>((resolve) => {
        end = resolve;
      });
      let one: Promise<A> | undefined;
      await new Promise<void>((resolve, reject) => {
        one = db().transaction(async (tx) => {
          const answer = await first(tx);
          resolve();
          await over;
          return answer;
        });
        one.catch(reject);
      });
      if (one === undefined) throw new Error('Nothing was begun.');
      const other = db().transaction(second);
      for (let waits = false; !waits;) {
        const { rows } = await db().execute<{ waits: boolean }>(
          sql`select count(*) > 0 as waits from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
        );
        waits = rows[0]?.waits === true;
      }
      end();
      return [await one, await other];
    }
    const chatsOfBoth = async (...both: Phone[]) =>
      Promise.all(both.map(async (one) => (await listOf(one)).map(({ id }) => id)));
    const declined = async () => {
      const pair = await two(db(), 'request');
      await act(pair.ben, pair.conversationId, 'decline');
      return pair;
    };
    const month = later(31 * DAY_MS);
    const dayIsOver = (tx: Tx) => dropExpired(tx, { now: month, limit: 1_000 });

    it.each(['ann', 'ben'] as const)(
      'is one chat, that of %s, once the old one is gone',
      async (who) => {
        const { ann, ben } = await declined();
        await db().transaction(dayIsOver);
        const [one, other] = who === 'ann' ? [ann, ben] : [ben, ann];
        const [first, second] = [await begins(one, other), await begins(other, one)];
        const [made, found] = await inOrder(first.run, second.run);
        expect(made).toMatchObject({ ok: true, queue: { id: first.chat } });
        // It stands in the list of whoever came second, as a request to them.
        expect(found).toEqual(no('request_not_accepted'));
        expect(await chatsOfBoth(ann, ben)).toEqual([[first.chat], [first.chat]]);
      },
    );

    it('is the one of who declined while the old one stands, whoever comes first', async () => {
      for (const isAnnFirst of [true, false]) {
        const { ann, ben, chat } = await declined();
        const [anns, bens] = [await begins(ann, ben), await begins(ben, ann)];
        const [first, second] = isAnnFirst ? [anns, bens] : [bens, anns];
        const answers = await inOrder(first.run, second.run);
        const [her, his] = isAnnFirst ? answers : answers.toReversed();
        // Before him she hears what she would of one that waits.
        if (isAnnFirst) expect(her).toMatchObject({ code: 'exists', queue: { id: chat } });
        else expect(her).toEqual(no('request_not_accepted'));
        expect(his).toMatchObject({ ok: true, queue: { id: bens.chat } });
        expect(await readQueue(db(), chat)).toBeNull();
        expect(await chatsOfBoth(ann, ben)).toEqual([[bens.chat], [bens.chat]]);
      }
    });

    it('takes a text of who asked along with the old one, and never says that it is stored', async () => {
      for (const isTextFirst of [true, false]) {
        const { ann, ben, chat } = await declined();
        const [text, device] = [await textOf(db(), chat, ann), await deviceOf(db(), ann)];
        const write = (tx: Tx) => writes.storeText(tx, { queueId: chat, device, text, now: NOW });
        const bens = await begins(ben, ann);
        const [said, made] = isTextFirst
          ? await inOrder(write, bens.run)
          : (await inOrder(bens.run, write)).toReversed();
        // Hers is in a chat that he has declined: he was never to read it. After him she hears that he
        // is the one who asks now.
        expect(said).toMatchObject(
          isTextFirst ? { ok: true, place: 3 } : no('request_not_accepted'),
        );
        expect(made).toMatchObject({ ok: true, queue: { id: bens.chat } });
        expect(
          await readMessagePlace(db(), { accountId: ann.account, message: text.message }),
        ).toBeNull();
        expect(await waitingFor(ben, bens.chat)).toEqual(['1 start', '2 text bytes']);
      }
    });

    it.each(['ann', 'ben'] as const)(
      'and the old one goes just then, is that of %s',
      async (who) => {
        const { ann, ben, chat } = await declined();
        const [one, other] = who === 'ann' ? [ann, ben] : [ben, ann];
        const [first, second] = [await begins(one, other), await begins(other, one)];
        const [, made] = await inOrder(dayIsOver, first.run);
        expect(made).toMatchObject({ ok: true, queue: { id: first.chat } });
        const found = await db().transaction(second.run);
        // It stands in the list of whoever came second, as a request to them.
        expect(found).toEqual(no('request_not_accepted'));
        expect(await readQueue(db(), chat)).toBeNull();
        expect(await chatsOfBoth(ann, ben)).toEqual([[first.chat], [first.chat]]);
      },
    );
  });

  it('says to an application who may write into the chat, by the rules of a text', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    const { account: stranger } = await person(db());
    const may = (accountId: string) =>
      db().transaction((tx) => writes.mayWriteInto(tx, { queueId: chat, accountId, now: NOW }));
    expect(await may(ann.account)).toEqual({ ok: true });
    expect(await may(ben.account)).toEqual(no('request_not_accepted'));
    expect(await may(stranger)).toEqual(no('not_found'));
    await act(ben, conversationId, 'accept');
    expect(await may(ben.account)).toEqual({ ok: true });
    await block(ben, ann);
    for (const { account } of [ann, ben]) {
      expect(await may(account)).toEqual(no('not_found'));
    }
  });

  it('in an older conversation without a chat is counted like one to somebody new', async () => {
    const { ann, ben, chat } = await two(db(), 'request');
    await db().execute(sql`delete from chat_queues where id = ${chat}::uuid`);
    await leavePackages(db(), ben);
    const counts = { ...toPerson(ben, 'request'), mayStart: () => Promise.reject(new Error('no')) };
    await expect(start(db(), ann, counts, [ben], { text: firstText() })).rejects.toThrow('no');
  });
});

describe('a change', () => {
  it('ends its epoch, and of two at once one counts', async () => {
    const { ann, ben, chat } = await two(db());
    const both = [await changeOf(db(), chat, ann), await changeOf(db(), chat, ben)] as const;
    const answers = await Promise.all([
      put(db(), chat, ann, both[0]),
      put(db(), chat, ben, both[1]),
    ]);
    expect(answers.map((answer) => (answer.ok ? answer.place : answer.code)).sort()).toEqual([
      2,
      'epoch_over',
    ]);
    expect(await readQueue(db(), chat)).toMatchObject({ epoch: 2, head: 2 });
    const [first] = both;
    expect(await put(db(), chat, ann, first)).toEqual(no('epoch_over'));
  });

  it('is due for a new device as soon as others can bring it in, and texts wait for it', async () => {
    const { ann, ben, chat } = await two(db());
    const before = await textOf(db(), chat, ann);
    const tablet = await secondPhone(ben);
    expect(await send(db(), chat, ann, before)).toEqual(no('list_changed'));
    // Nobody could bring it in yet.
    const { device } = tablet.core.device;
    const absent = async () =>
      (await readPeople(db(), chat, null))?.people.flatMap((one) => one.absent);
    expect(await absent()).toEqual([device]);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    const known = (await readQueue(db(), chat))?.lists ?? 0;
    await leavePackages(db(), tablet);
    expect((await readQueue(db(), chat))?.lists).toBe(known + 1);
    await leavePackages(db(), tablet);
    expect((await readQueue(db(), chat))?.lists).toBe(known + 1);
    expect(await absent()).toEqual([]);
    expect(await say(db(), chat, ann)).toEqual(no('members_changed'));
    expect(await say(db(), chat, tablet)).toEqual(no('device_not_active'));
    expect(await change(db(), chat, ann, { add: [tablet] })).toMatchObject({ ok: true });
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await say(db(), chat, tablet)).toMatchObject({ ok: true });
    expect(await listOf(tablet)).toMatchObject([{ id: chat, isInside: true, invitedAt: 3 }]);
  });

  it('is due when a device goes, which gets nothing from that moment on', async () => {
    const { ann, ben, chat } = await two(db());
    const tablet = await secondPhone(ben);
    await leavePackages(db(), tablet);
    await change(db(), chat, ann, { add: [tablet] });
    await say(db(), chat, ann);
    const gone = await deviceOf(db(), tablet);
    await takeOff(ben, tablet, 2);
    await expect(deviceOf(db(), tablet)).rejects.toThrow('no device');
    expect(await waitingFor(tablet, chat)).toEqual([]);
    expect(await say(db(), chat, ann)).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { remove: [ref(ben)] })).toEqual(no('members_changed'));
    expect(
      await change(db(), chat, ann, { remove: [{ account: ben.account, device: gone.id }] }),
    ).toMatchObject({ ok: true });
    expect(await waitingFor(tablet, chat)).toEqual([]);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
  });

  it('brings in nobody who does not belong there, and nobody under another name', async () => {
    const { ann, ben, chat } = await two(db());
    const cat = await person(db());
    expect(await change(db(), chat, ann, { add: [cat] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { add: [ben] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { add: [ann] })).toEqual(no('members_changed'));
    const tablet = await secondPhone(ben);
    const wrong = await changeOf(db(), chat, ann, { add: [tablet] });
    const [device] = wrong.invitation?.devices ?? [];
    if (wrong.invitation === null || device === undefined) {
      throw new Error('There is no invitation.');
    }
    const devices = [{ ...device, account: ann.account }];
    expect(
      await put(db(), chat, ann, { ...wrong, invitation: { ...wrong.invitation, devices } }),
    ).toEqual(no('members_changed'));
  });

  it('that only renews keys is free for the first ones, then eight a day; others never count', async () => {
    const { ann, ben, chat } = await two(db());
    const free = PROTECTED_LIMITS.renewOnEntering;
    for (let n = 0; n < free + PROTECTED_LIMITS.renewalsPerDay; n += 1) {
      expect(await change(db(), chat, n % 2 === 0 ? ann : ben)).toMatchObject({ ok: true });
    }
    expect(await change(db(), chat, ann)).toEqual(no('later'));
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    const tablet = await secondPhone(ben);
    expect(await change(db(), chat, ann, { add: [tablet] })).toMatchObject({ ok: true });
    expect(await change(db(), chat, ann)).toEqual(no('later'));
    expect(await change(db(), chat, ann, {}, later(DAY_MS))).toMatchObject({ ok: true });
  });

  it('that moves no device and is no renewal is counted by the hour', async () => {
    const { ann, chat } = await two(db());
    const roles = async (now: Date) =>
      put(db(), chat, ann, await changeOf(db(), chat, ann, {}, { isRenewal: false }), now);
    for (let n = 0; n < PROTECTED_LIMITS.changesPerHour; n += 1) {
      expect(await roles(NOW)).toMatchObject({ ok: true });
    }
    expect(await roles(NOW)).toEqual(no('too_many_changes'));
    expect(await roles(later(DAY_MS / 24))).toMatchObject({ ok: true });
  });
});

describe('a request that waits', () => {
  const answer = async (one: Phone, conversationId: string) =>
    db().transaction((tx) => acceptConversation(tx, { viewerId: one.account, conversationId }));
  const pageOf = async (one: Phone) =>
    readQueues(db(), { ...at(one), after: null, sees: host.store.visibleTo });
  /** Who was told of a chat since the first `after` notes, one note after the other. */
  const toldSince = async (chat: string, after: number) =>
    (await toldOf(db(), chat)).slice(after).map((note) => (note as { u?: string[] }).u ?? []);
  const packageOf = async (one: Phone) =>
    (await one.core.packages.make(1, false, SECONDS)).packages[0]?.package ?? new Uint8Array();
  const askAgain = async (one: Phone, queueId: string) => {
    const device = await deviceOf(db(), one);
    const bytes = await packageOf(one);
    return db().transaction((tx) =>
      writes.askAgain(tx, { queueId, device, package: bytes, now: NOW }),
    );
  };

  it('stirs the devices of who was asked with its texts and with nothing else', async () => {
    const { ann, ben, chat, conversationId } = await two(db(), 'request');
    const before = (await toldOf(db(), chat)).length;
    for (let time = 0; time < 3; time += 1) {
      expect(await askAgain(ann, chat)).toEqual(no('awaiting_reply'));
      expect(await askAgain(ben, chat)).toEqual(no('request_not_accepted'));
    }
    expect(await toldSince(chat, before)).toEqual([]);
    expect(await change(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await toldSince(chat, before)).toEqual([[ann.account]]);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    const both = [ann.account, ben.account].sort();
    expect(await toldSince(chat, before)).toEqual([[ann.account], both]);
    await answer(ben, conversationId);
    expect(await change(db(), chat, ann)).toMatchObject({ ok: true });
    expect((await toldSince(chat, before)).at(-1)).toEqual(both);
  });

  it('is named with nineteen others, older accounts first, and the next moves up', async () => {
    const ben = await person(db());
    const friend = await person(db());
    expect(await start(db(), friend, toPerson(ben), [ben])).toMatchObject({ ok: true });
    const asked: { chat: string; conversationId: string; from: Phone }[] = [];
    for (let days = 1; days <= 22; days += 1) {
      const from = await firstPhone(db());
      await db().execute(
        sql`update users set created_at = ${later(-days * DAY_MS).toISOString()}::timestamptz
            where id = ${from.account}::uuid`,
      );
      await leavePackages(db(), ben);
      const begun = await start(db(), from, toPerson(ben, 'request'), [ben], { text: firstText() });
      if (!begun.ok) {
        throw new Error(begun.code);
      }
      asked.push({ from, chat: begun.queue.id, conversationId: begun.queue.conversationId ?? '' });
    }
    // From the oldest account to the youngest one.
    asked.reverse();
    const named = async () => {
      const { queues, moreRequests } = await pageOf(ben);
      const waiting = queues.flatMap(({ id, isRequest }) => (isRequest ? [id] : []));
      return { waiting: waiting.sort(), others: queues.length - waiting.length, moreRequests };
    };
    const from = (first: number, to: number) =>
      asked
        .slice(first, to)
        .map(({ chat }) => chat)
        .sort();
    expect(await named()).toEqual({ waiting: from(0, 20), others: 1, moreRequests: true });
    // Who is not among them is told nothing, and stirs nobody.
    const last = asked[21];
    if (last === undefined) {
      throw new Error('There are 22.');
    }
    const before = (await toldOf(db(), last.chat)).length;
    expect(await say(db(), last.chat, last.from)).toMatchObject({ ok: true });
    expect(await toldSince(last.chat, before)).toEqual([[last.from.account]]);
    expect(await pageOf(last.from)).toMatchObject({
      queues: [{ isRequest: false }],
      moreRequests: false,
    });
    await answer(ben, asked[0]?.conversationId ?? '');
    expect(await named()).toEqual({ waiting: from(1, 21), others: 2, moreRequests: true });
    await answer(ben, asked[1]?.conversationId ?? '');
    expect(await named()).toEqual({ waiting: from(2, 22), others: 3, moreRequests: false });
  });
});

describe('an invitation', () => {
  const read = (one: Phone, queueId: string, place: number) =>
    readInvitation(db(), { ...at(one), queueId, place });
  const take = (one: Phone, queueId: string, place: number) =>
    db().transaction((tx) =>
      noteInvitationTaken(tx, { deviceId: one.core.device.device, queueId, place }),
    );

  it('gives each device its own part, once, and goes with the last of them', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    const [forBen, forCat] = [await read(ben, chat, 1), await read(cat, chat, 1)];
    expect(forBen?.welcome).toEqual(forCat?.welcome);
    expect(forBen?.tree).toHaveLength(2);
    expect(forBen?.secrets).not.toEqual(forCat?.secrets);
    expect(await read(ann, chat, 1)).toBeNull();
    const left = async () => {
      const [row] = await db().execute<{ n: number }>(
        sql`select count(*)::int as n from chat_invitations where queue_id = ${chat}::uuid`,
        'objects',
      );
      return row?.n;
    };
    await take(ben, chat, 1);
    expect(await read(ben, chat, 1)).toBeNull();
    expect(await read(cat, chat, 1)).not.toBeNull();
    expect(await left()).toBe(1);
    await take(cat, chat, 1);
    expect(await left()).toBe(0);
  });

  it('ends also when the last two take it at once', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    await Promise.all([take(ben, chat, 1), take(cat, chat, 1)]);
    const rows = await db().execute(
      sql`select 1 from chat_invitations where queue_id = ${chat}::uuid`,
      'objects',
    );
    expect(rows).toHaveLength(0);
  });

  /** Pieces of a tree with this many bytes each, stored before. */
  const pieces = async (count: number, bytes: number) => {
    const named = treePieces(host).namePieces(
      Array.from({ length: count }, () => randomBytes(bytes)),
    );
    const all = (named ?? []).map((piece) => ({ ...piece, objectKey: null }));
    await db().transaction((tx) => storePieces(tx, { pieces: all, now: NOW }));
    return all.map(({ hash }) => hash);
  };

  it('of two has a small tree, whatever was stored before, and names each piece once', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const begun = await start(db(), ann, toPerson(cat), [cat]);
    if (!begun.ok) {
      throw new Error(begun.code);
    }
    const { queue } = begun;
    const device = await deviceOf(db(), ann);
    await db().execute(
      sql`update chat_cursors set rejoin_package = ''::bytea where queue_id = ${queue.id}::uuid
            and device_id = ${cat.core.device.device}::uuid`,
    );
    const many = await pieces(17, 32 * 1024);
    const [one = ''] = many;
    const bringing = async (who: Phone, named: readonly string[]) => {
      const invitation = await invitationFor(db(), [who]);
      return invitation === null ? null : { ...invitation, tree: named };
    };
    const tooLarge = { refusal: no('too_large') };
    for (const named of [Array.from({ length: 1_024 }, () => one), [one, one], many]) {
      const invitation = await bringing(ben, named);
      await expect(start(db(), ann, toPerson(ben), [ben], { invitation })).rejects.toMatchObject(
        tooLarge,
      );
      const next = {
        period: 2,
        epoch: 1,
        previousPlace: queue.head,
        invitation: await bringing(cat, named),
        roster: null,
        text: null,
      };
      const period = db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: queue.id, device, start: next, now: NOW }),
      );
      await expect(period).rejects.toMatchObject(tooLarge);
      const again = await changeOf(db(), queue.id, ann, { add: [cat], remove: [ref(cat)] });
      const change = { ...again, invitation: await bringing(cat, named) };
      expect(await put(db(), queue.id, ann, change)).toEqual(no('too_large'));
    }
    const invitation = await bringing(ben, many.slice(0, 16));
    expect(await start(db(), ann, toPerson(ben), [ben], { invitation })).toMatchObject({
      ok: true,
    });
  });

  it('that grew too large is not read, and nothing of it is', async () => {
    const { ben, chat } = await two(db());
    const [one = ''] = await pieces(1, 32 * 1024);
    await db().execute(
      sql`update chat_invitations set tree = array_fill(decode(${one}, 'hex'), array[1024])
          where queue_id = ${chat}::uuid`,
    );
    const got: unknown[] = [];
    const watched = new Proxy(db(), {
      get: (target, key) =>
        key === 'execute'
          ? async (...args: Parameters<typeof target.execute>) => {
              const rows: unknown = await target.execute(...args);
              got.push(rows);
              return rows;
            }
          : (Reflect.get(target, key) as unknown),
    });
    expect(await readInvitation(watched, { ...at(ben), queueId: chat, place: 1 })).toBeNull();
    expect(got).toHaveLength(2);
    expect(JSON.stringify(got)).not.toContain('"body"');
  });

  it('keeps its tree, and a tree that nobody names goes after a day', async () => {
    const { ben, chat } = await two(db());
    const sweep = (now: Date) => db().transaction((tx) => dropPieces(tx, { now, limit: 10_000 }));
    const left = async () => (await read(ben, chat, 1))?.tree.length ?? null;
    await sweep(later(2 * DAY_MS));
    expect(await left()).toBe(2);
    const loose = await tree(db());
    const there = async () => {
      const [row] = await db().execute<{ n: number }>(
        sql`select count(*)::int as n from chat_tree_pieces
            where encode(hash, 'hex') = any(${sql.param([...loose])}::text[])`,
        'objects',
      );
      return row?.n;
    };
    await sweep(later(DAY_MS / 2));
    expect(await there()).toBe(2);
    const gone = await sweep(later(2 * DAY_MS));
    expect(gone.dropped).toBeGreaterThanOrEqual(2);
    expect(await there()).toBe(0);
  });
});

describe('a group', () => {
  it('goes on without its only admin when somebody is suspended, who gets nothing', async () => {
    const [ann, ben, cat, dan] = [
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
    ];
    // Ann alone could take somebody out, and Ann is not there.
    const { chat } = await group(db(), [ann, ben, cat, dan]);
    await say(db(), chat, ben);
    await setStatus(cat, 'suspended');
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true, place: 3 });
    expect(await say(db(), chat, dan)).toMatchObject({ ok: true, place: 4 });
    expect(await listOf(cat)).toHaveLength(1);
    expect(await waitingFor(cat, chat)).toEqual([]);
    expect(await say(db(), chat, cat)).toMatchObject({ ok: false });
    expect(await change(db(), chat, cat)).toMatchObject({ ok: false });
    const people = await readPeople(db(), chat, null);
    const { device } = cat.core.device;
    const stopped = people?.people.filter((one) => one.isClosed || one.isSuspended);
    expect(stopped).toMatchObject([
      { account: cat.account, devices: [device], isClosed: false, isSuspended: true },
    ]);
    // Ann comes back and takes the device out.
    expect(await change(db(), chat, ann, { remove: [ref(cat)] })).toMatchObject({ ok: true });
    const after = (await readPeople(db(), chat, null))?.people ?? [];
    expect(after.find((one) => one.isSuspended)?.devices).toEqual([]);
  });

  it('gives somebody back who was suspended all that comes after it, and never what came between', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    await say(db(), chat, ben);
    await setStatus(cat, 'suspended');
    await setStatus(cat, 'suspended');
    await say(db(), chat, ben);
    await change(db(), chat, ben);
    await say(db(), chat, ben);
    await setStatus(cat, 'active');
    await say(db(), chat, ben);
    // The change stays: without it the device could not read what follows.
    const all = ['2 text bytes', '3 text', '4 change bytes', '5 text', '6 text bytes'];
    expect(await waitingFor(cat, chat, 1)).toEqual(all);
    await setStatus(cat, 'suspended');
    await say(db(), chat, ben);
    await setStatus(cat, 'active');
    expect(await waitingFor(cat, chat, 1)).toEqual([...all, '7 text']);
    expect(await say(db(), chat, cat)).toMatchObject({ ok: true });
    const { queues } = await readEnvelopes(db(), { ...at(cat), queues: [{ chat, after: 2 }] });
    expect(queues[0]?.envelopes[0]).toMatchObject({ place: 3, message: null, bytes: null });
  });

  it('goes on when somebody closed the account, and when the account is gone', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    // The leave that the app sends before the account closes is an ordinary text.
    expect(await say(db(), chat, cat)).toMatchObject({ ok: true });
    await setStatus(cat, 'closing');
    expect(await say(db(), chat, cat)).toMatchObject({ ok: false });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    expect(await waitingFor(cat, chat)).toEqual([]);
    await db().transaction(async (tx) => {
      await tx.execute(sql`delete from room_members where user_id = ${cat.account}::uuid`);
      await tx.execute(sql`delete from users where id = ${cat.account}::uuid`);
      await noteRoomMoved(tx, room);
    });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    const people = (await readPeople(db(), chat, null))?.people ?? [];
    expect(people.map(({ account }) => account)).toEqual([ann.account, ben.account].sort());
    expect(await change(db(), chat, ben, { remove: [ref(cat)] })).toMatchObject({ ok: true });
    // Once more puts right a book that is right already: it moves nobody, and counts like a change of roles.
    const { devices } = (await readPeople(db(), chat, null))?.people[0] ?? {};
    expect(await change(db(), chat, ben, { remove: [ref(cat)] })).toMatchObject({ ok: true });
    expect((await readPeople(db(), chat, null))?.people[0]?.devices).toEqual(devices);
  });

  it('goes on when somebody left and only ordinary members are there, until its owner is back', async () => {
    const [ann, ben, cat, dan] = [
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
    ];
    const { room, chat } = await group(db(), [ann, ben, cat, dan]);
    await leaveRoom(room, cat);
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    expect(await say(db(), chat, dan)).toMatchObject({ ok: true });
    expect(await listOf(cat)).toEqual([]);
    expect(await waitingFor(cat, chat)).toEqual([]);
    expect(await say(db(), chat, cat)).toEqual(no('not_found'));
    // Ann can make the change, so she makes it before she writes.
    expect(await say(db(), chat, ann)).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { remove: [ref(cat)] })).toMatchObject({ ok: true });
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
  });

  it('waits for a change that every member can make', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    const tablet = await secondPhone(cat);
    await leavePackages(db(), tablet);
    // One that only has to come in holds up nobody: its owner may have left packages no one can use.
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    expect(await change(db(), chat, ben, { add: [tablet] })).toMatchObject({ ok: true });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    await takeOff(cat, tablet, 2);
    expect(await say(db(), chat, ben)).toEqual(no('members_changed'));
    expect(await change(db(), chat, ben, { remove: [ref(tablet)] })).toMatchObject({ ok: true });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
  });

  it('takes a new member in with one change', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { room, chat } = await group(db(), [ann, ben]);
    const lists = (await readQueue(db(), chat))?.lists ?? 0;
    expect(await readPeople(db(), chat, lists)).toBeNull();
    await joinRoom(db(), room, cat.account);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    const news = await readPeople(db(), chat, lists);
    expect(news?.people.find(({ account }) => account === cat.account)).toEqual({
      account: cat.account,
      role: 'member',
      since: null,
      identity: expect.any(String) as string,
      listNumber: 1,
      devices: [],
      absent: [],
      isClosed: false,
      isSuspended: false,
    });
    // Only those who lead it bring a person.
    expect(await change(db(), chat, ben, { add: [cat] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { add: [cat] })).toMatchObject({ ok: true });
    expect(await say(db(), chat, cat)).toMatchObject({ ok: true });
  });

  it('is begun by its owner alone, and a new period also by an admin', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { room, chat } = await group(db(), [ann, ben]);
    expect(await start(db(), ben, { kind: 'group', room }, [ann])).toEqual(no('members_changed'));
    await joinRoom(db(), room, cat.account, 'admin');
    expect(await change(db(), chat, ann, { add: [cat] })).toMatchObject({ ok: true });
    const again = async (one: Phone, others: readonly Phone[]) => {
      const queue = await readQueue(db(), chat);
      const device = await deviceOf(db(), one);
      const people = await rosterFor(db(), room, { by: one.account, isStart: true });
      const next = {
        ...{ period: (queue?.period ?? 0) + 1, epoch: 1, previousPlace: queue?.head ?? 0 },
        ...{ invitation: await invitationFor(db(), others, people), roster: null, text: null },
      };
      return db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
      );
    };
    expect(await again(ben, [ann, cat])).toEqual(no('members_changed'));
    // Ann is away or suspended, and nobody can follow any more.
    await setStatus(ann, 'suspended');
    expect(await again(cat, [ben])).toMatchObject({ ok: true, queue: { period: 2 } });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
  });

  it('says which device sent a change or began the period, and of a text nothing', async () => {
    const [ann, ben, cat] = [await person(db()), await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben, cat]);
    await change(db(), chat, ben);
    await say(db(), chat, ben);
    const { queues } = await readEnvelopes(db(), { ...at(cat), queues: [{ chat, after: 0 }] });
    expect(queues[0]?.envelopes.map(({ kind, sender }) => ({ kind, sender }))).toEqual([
      { kind: 'start', sender: ref(ann) },
      { kind: 'change', sender: ref(ben) },
      { kind: 'text', sender: null },
    ]);
    const pair = await two(db());
    await change(db(), pair.chat, pair.ann);
    const own = await readEnvelopes(db(), {
      ...at(pair.ben),
      queues: [{ chat: pair.chat, after: 0 }],
    });
    expect(own.queues[0]?.envelopes.map(({ sender }) => sender)).toEqual([null, null]);
  });

  it('puts a book right that says other devices are inside than are', async () => {
    const [ann, ben, cat, dan] = [
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
    ];
    const { chat } = await group(db(), [ann, ben, cat]);
    // Ben said that he brought the tablet in, and the change did not: it is brought in once more.
    const tablet = await secondPhone(cat);
    await leavePackages(db(), tablet);
    expect(await change(db(), chat, ben, { add: [tablet] })).toMatchObject({ ok: true });
    expect(await change(db(), chat, ann, { add: [tablet] })).toMatchObject({ ok: true });
    // He took a phone in and did not say so: it goes out, though the book never had it.
    expect(await change(db(), chat, ann, { remove: [ref(dan)] })).toMatchObject({ ok: true });
    // Or it belongs into the group: then it goes out and in with one change.
    const watch = await secondPhone(ben);
    await leavePackages(db(), watch);
    expect(await change(db(), chat, ann, { add: [watch], remove: [ref(watch)] })).toMatchObject({
      ok: true,
    });
    expect(await say(db(), chat, watch)).toMatchObject({ ok: true });
    // Nobody takes out a device that is inside and belongs there.
    expect(await change(db(), chat, ben, { remove: [ref(tablet)] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ben, { add: [tablet], remove: [ref(tablet)] })).toEqual(
      no('members_changed'),
    );
    // And such a change moves nobody in the book, so it is counted like one of roles.
    const { changesPerHour } = PROTECTED_LIMITS;
    const answers = [];
    for (let n = 0; n <= changesPerHour; n += 1) {
      answers.push(await change(db(), chat, ann, { remove: [ref(dan)] }));
    }
    expect(answers.at(-1)).toEqual(no('too_many_changes'));
    const pair = await two(db());
    expect(await change(db(), pair.chat, pair.ann, { remove: [ref(dan)] })).toEqual(
      no('members_changed'),
    );
  });

  it('holds so many devices and no more, and says so before anything is stored', async () => {
    const [ann, ben, cat, dan] = [
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
    ];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    // Places of devices nobody has any more: three more fit in.
    const { groupDevices } = PROTECTED_LIMITS;
    await db().execute(
      sql`insert into chat_cursors (queue_id, device_id)
          select ${chat}::uuid, gen_random_uuid() from generate_series(1, ${groupDevices - 3})`,
    );
    await joinRoom(db(), room, dan.account);
    const before = await readQueue(db(), chat);
    expect(await change(db(), chat, ann, { add: [dan] })).toEqual(no('too_large'));
    expect(await readQueue(db(), chat)).toEqual(before);
    await setStatus(cat, 'suspended');
    expect(await change(db(), chat, ann, { add: [dan], remove: [ref(cat)] })).toMatchObject({
      ok: true,
    });
    const most = { ...(await invitationFor(db(), [ben])) } as InvitationIn;
    const [one] = most.devices;
    const tooMany = { ...most, devices: Array.from({ length: groupDevices }, () => one) };
    const device = await deviceOf(db(), ann);
    const queue = await readQueue(db(), chat);
    const next = {
      ...{ period: 2, epoch: 1, previousPlace: queue?.head ?? 0 },
      ...{ invitation: tooMany as InvitationIn, roster: null, text: null },
    };
    expect(
      await db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
      ),
    ).toEqual(no('too_large'));
  });

  it('tells those who lead it who is suspended, who is gone for good, and who is invited', async () => {
    const [ann, ben, cat, dan, eve] = [
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
      await person(db()),
    ];
    const { room, chat } = await group(db(), [ann, ben, cat, dan]);
    await setStatus(cat, 'suspended');
    await setStatus(dan, 'closing');
    const invite = async (to: Phone, by: Phone, status: string, days: number) =>
      db().execute(
        sql`insert into room_invitations (id, room_id, inviter_id, invitee_id, group_name, silent, status,
                                          created_at, expires_at, decided_at)
            values (gen_random_uuid(), ${room}::uuid, ${by.account}::uuid, ${to.account}::uuid, 'x', false,
                    ${status}, ${NOW.toISOString()}::timestamptz,
                    ${NOW.toISOString()}::timestamptz + make_interval(days => ${days}),
                    case when ${status} <> 'pending' then ${NOW.toISOString()}::timestamptz end)`,
      );
    await invite(eve, ann, 'pending', 7);
    const askedBy = async (viewer: Phone) =>
      (await readPeople(db(), chat, null, { viewer: viewer.account, now: NOW }))?.people ?? [];
    const seen = await askedBy(ann);
    const find = (one: Phone) => seen.find(({ account }) => account === one.account);
    expect(find(cat)).toMatchObject({ isClosed: false, isSuspended: true });
    expect(find(dan)).toMatchObject({ isClosed: true, isSuspended: false });
    expect(find(ben)).toMatchObject({ isClosed: false, isSuspended: false });
    expect(find(eve)).toMatchObject({ role: 'invited', listNumber: 1, devices: [], absent: [] });
    // An ordinary member sees who is in it, and nobody else.
    expect((await askedBy(ben)).map(({ account }) => account)).not.toContain(eve.account);
    expect((await readPeople(db(), chat, null))?.people).toHaveLength(4);
    // One that was declined looks open for as long as it would be, so nobody learns of the no.
    await db().execute(sql`update room_invitations set status = 'declined', decided_at = now()`);
    expect((await askedBy(ann)).map(({ account }) => account)).toContain(eve.account);
    await db().execute(sql`update room_invitations set status = 'revoked'`);
    expect((await askedBy(ann)).map(({ account }) => account)).not.toContain(eve.account);
  });

  it('gets its first renewals again with a new period, whose tree is new', async () => {
    const [ann, ben] = [await person(db()), await person(db())];
    const { chat } = await group(db(), [ann, ben]);
    const renewUntilLater = async (): Promise<number> => {
      for (let n = 0; ; n += 1) {
        // What one person may do of it has a test of its own.
        await db().execute(sql`update chat_people set renewals = 0 where queue_id = ${chat}::uuid`);
        const answer = await change(db(), chat, ann);
        if (!answer.ok) {
          expect(answer).toEqual(no('later'));
          return n;
        }
      }
    };
    const { renewOnEntering, renewalsPerDay } = PROTECTED_LIMITS;
    expect(await renewUntilLater()).toBe(renewOnEntering + renewalsPerDay);
    const queue = await readQueue(db(), chat);
    const { invitation } = await changeOf(db(), chat, ann, { add: [ben] });
    const device = await deviceOf(db(), ann);
    const next = {
      ...{ period: 2, epoch: 1, previousPlace: queue?.head ?? 0 },
      ...{ invitation, roster: null, text: null },
    };
    const begun = await db().transaction((tx) =>
      writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
    );
    expect(begun).toMatchObject({ ok: true });
    // Those of the day are used up, whatever the period.
    expect(await renewUntilLater()).toBe(renewOnEntering);
  });
});

describe('a new period', () => {
  /** Makes a new period out of what the server says now. What it gives back sends it. */
  const prepare = async (
    one: Phone,
    other: Phone,
    chat: string,
    previousPlace?: number,
    epoch = 1,
    by = 1,
  ) => {
    const queue = await readQueue(db(), chat);
    const { invitation } = await changeOf(db(), chat, one, { add: [other] });
    const device = await deviceOf(db(), one);
    const next = {
      period: (queue?.period ?? 0) + by,
      epoch,
      previousPlace: previousPlace ?? queue?.head ?? 0,
      invitation,
      roster: null,
      text: firstText({ period: (queue?.period ?? 0) + by, sendNumber: 8 }),
    };
    return () =>
      db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
      );
  };
  const begin = async (...input: Parameters<typeof prepare>) => (await prepare(...input))();

  it('goes on with the places, and what was sent before can still be fetched', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    expect(await begin(ben, ann, chat, 1)).toEqual(no('epoch_over'));
    expect(await begin(ben, ann, chat)).toMatchObject({
      ok: true,
      queue: { period: 2, epoch: 1, head: 4, changeDue: 'no' },
    });
    expect(await waitingFor(ann, chat, 1)).toEqual(['2 text bytes', '3 start', '4 text bytes']);
    expect(await listOf(ann)).toMatchObject([{ fetched: 1, invitedAt: 3, isInside: true }]);
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true, place: 5 });
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true, place: 6 });
  });

  it('keeps nothing of before for the device that began it', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    expect(await begin(ben, ann, chat)).toMatchObject({ ok: true });
    expect(await listOf(ben)).toMatchObject([{ fetched: 3 }]);
    expect(await listOf(ann)).toMatchObject([{ fetched: 1 }]);
  });

  it('may pass over periods the server has lost, and never goes back', async () => {
    const { ann, ben, chat } = await two(db());
    for (const by of [-1, 0, 1_001, 2 ** 31]) {
      expect(await begin(ben, ann, chat, undefined, 1, by)).toEqual(no('period_over'));
    }
    expect(await begin(ben, ann, chat, undefined, 1, 3)).toMatchObject({
      ok: true,
      queue: { period: 4 },
    });
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
  });

  it('begins with the epoch of a new group, and no other', async () => {
    const { ann, ben, chat } = await two(db());
    expect(await begin(ben, ann, chat, undefined, 2 ** 31 - 1)).toEqual(no('epoch_over'));
    expect(await begin(ben, ann, chat, undefined, 0)).toEqual(no('epoch_over'));
  });

  it('gives a chat of two no new count of renewals', async () => {
    const { ann, ben, chat } = await two(db());
    const most = PROTECTED_LIMITS.renewOnEntering + PROTECTED_LIMITS.renewalsPerDay;
    for (let n = 0; n < most; n += 1) {
      expect(await change(db(), chat, ann)).toMatchObject({ ok: true });
    }
    expect(await begin(ben, ann, chat)).toMatchObject({ ok: true });
    expect(await change(db(), chat, ann)).toEqual(no('later'));
  });

  it('is begun once when both do it at the same moment', async () => {
    const { ann, ben, chat } = await two(db());
    // Both saw the same state. Otherwise a slow one would only begin the period after.
    const [anns, bens] = [await prepare(ann, ben, chat), await prepare(ben, ann, chat)];
    const answers = await Promise.all([anns(), bens()]);
    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.code)).sort()).toEqual([
      'ok',
      'period_over',
    ]);
    expect((await readQueue(db(), chat))?.period).toBe(2);
  });
});

describe('a device that cannot follow any more', () => {
  it('asks the others, and goes out and in with one change', async () => {
    const { ann, ben, chat } = await two(db());
    const askAgain = async (one: Phone, bytes: Uint8Array, now = NOW) => {
      const device = await deviceOf(db(), one);
      return db().transaction((tx) =>
        writes.askAgain(tx, { queueId: chat, device, package: bytes, now }),
      );
    };
    const packages = async (one: Phone) => {
      const made = await one.core.packages.make(1, false, SECONDS);
      return made.packages[0]?.package ?? new Uint8Array();
    };
    expect(await askAgain(ben, await packages(ann))).toEqual(no('package_invalid'));
    const late = new Date(NOW.getTime() + 85 * 86_400_000);
    expect(await askAgain(ben, await packages(ben), late)).toEqual(no('clock_wrong'));
    expect(await change(db(), chat, ann, { add: [ben], remove: [ref(ben)] })).toEqual(
      no('members_changed'),
    );
    const own = await packages(ben);
    const told = async () => (await toldOf(db(), chat)).length;
    const quiet = await told();
    expect(await askAgain(ben, own)).toEqual({ ok: true });
    expect(await told()).toBe(quiet + 1);
    // While it asks already, nobody is stirred again.
    expect(await askAgain(ben, own)).toEqual({ ok: true });
    expect(await told()).toBe(quiet + 1);
    const [seen] = await listOf(ann);
    expect(seen?.rejoins).toMatchObject([ref(ben)]);
    expect([...(seen?.rejoins[0]?.package ?? [])]).toEqual([...own]);
    // Nobody waits for it.
    expect(await say(db(), chat, ann)).toMatchObject({ ok: true });
    expect(await change(db(), chat, ann, { add: [ben] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { remove: [ref(ben)] })).toEqual(no('members_changed'));
    expect(await change(db(), chat, ann, { add: [ben], remove: [ref(ben)] })).toMatchObject({
      ok: true,
      place: 3,
    });
    expect((await listOf(ann))[0]?.rejoins).toEqual([]);
    expect(await listOf(ben)).toMatchObject([{ invitedAt: 3, isInside: true }]);
    const cat = await person(db());
    expect(await askAgain(cat, await packages(cat))).toEqual(no('not_found'));
    // Somebody blocked stirs nothing with it.
    await block(ann, ben);
    const before = await told();
    expect(await askAgain(ben, await packages(ben))).toEqual(no('not_found'));
    expect(await told()).toBe(before);
  });
});

describe('reading', () => {
  it('leaves out a chat with somebody blocked, for both, until the block is over', async () => {
    const { ann, ben, chat } = await two(db());
    await block(ben, ann);
    expect(await listOf(ann)).toEqual([]);
    expect(await listOf(ben)).toEqual([]);
    await db().execute(sql`delete from blocks where blocker_id = ${ben.account}::uuid`);
    expect(await listOf(ann)).toMatchObject([{ id: chat }]);
  });

  it('names devices that ask to come in again up to a size, and one of each chat first', async () => {
    const ann = await person(db());
    const chats: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      const other = await person(db());
      const begun = await start(db(), ann, toPerson(other), [other]);
      if (!begun.ok) {
        throw new Error(begun.code);
      }
      chats.push(begun.queue.id);
      await db().execute(
        sql`update chat_cursors set rejoin_package = ${randomBytes(600 * 1024)}
            where queue_id = ${begun.queue.id}::uuid
              and device_id = ${other.core.device.device}::uuid`,
      );
    }
    const { queues } = await readQueues(db(), {
      ...at(ann),
      after: null,
      sees: host.store.visibleTo,
    });
    // Three are over the size, so the fourth waits until one of them has been let in.
    const asking = queues.filter(({ rejoins }) => rejoins.length > 0).map(({ id }) => id);
    expect(asking).toEqual([...chats].sort().slice(0, 3));
  });

  it('takes many chats at once and says when there is more', async () => {
    const first = await two(db());
    const { ann } = first;
    const ben = await person(db());
    const second = await start(db(), ann, toPerson(ben), [ben]);
    const chat = second.ok ? second.queue.id : '';
    const big = new Uint8Array(32 * 1024);
    for (let n = 0; n < 40; n += 1) {
      await say(db(), first.chat, ann, { envelope: big });
    }
    await say(db(), chat, ann);
    const queues = [
      { chat: first.chat, after: 1 },
      { chat, after: 1 },
    ];
    const one = await readEnvelopes(db(), { ...at(ann), queues });
    const got = one.queues[0]?.envelopes.length ?? 0;
    expect(got).toBeGreaterThan(20);
    expect(got).toBeLessThan(40);
    expect(one.more).toBe(true);
    const rest = await readEnvelopes(db(), {
      ...at(ann),
      queues: [
        { chat: first.chat, after: 1 + got },
        { chat, after: 1 },
      ],
    });
    expect(rest.queues[0]?.envelopes).toHaveLength(40 - got);
    expect(rest.queues[1]?.envelopes).toHaveLength(1);
    expect(rest.more).toBe(false);
  });

  it('is noted for many chats, never back and never beyond the last place', async () => {
    const { ann, ben, chat } = await two(db());
    await say(db(), chat, ann);
    await say(db(), chat, ann);
    const note = async (place: number) => {
      const deviceId = ben.core.device.device;
      await db().transaction((tx) =>
        noteFetched(tx, {
          deviceId,
          queues: [
            { chat, place },
            { chat: randomUUID(), place },
          ],
        }),
      );
      return (await listOf(ben))[0]?.fetched;
    };
    expect(await note(2)).toBe(2);
    expect(await note(1)).toBe(2);
    expect(await note(99)).toBe(3);
  });
});

it('says when two own devices begin the chat of the account at once', async () => {
  const one = await person(db());
  const answers = await Promise.allSettled([
    start(db(), one, { kind: 'own' }, []),
    start(db(), one, { kind: 'own' }, []),
  ]);
  const good = answers.filter((each) => each.status === 'fulfilled' && each.value.ok);
  expect(good).toHaveLength(1);
  const [other] = answers.filter((each) => !good.includes(each));
  if (other?.status === 'rejected') {
    expect(other.reason).toBeInstanceOf(ChatRaceError);
  } else {
    expect(other?.value).toMatchObject({ code: 'exists' });
  }
});
