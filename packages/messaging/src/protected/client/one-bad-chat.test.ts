import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ServerRefusal } from './http-post.ts';

// Eve has written something, or is something, that the server cannot deal with: its answers about her
// chat make no sense, or fail altogether. Everybody else's texts come and go as if nothing had happened.

type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Fetched = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
type Lists = ProtectedRoutes['POST /chat-identities']['answer'];

const PEOPLE = 20;
let world = new World();
let eves: { chat: Uuid; account: Uuid } | null = null;
let isBad = false;
let way: Way | null = null;
beforeEach(() => {
  world = new World();
  eves = null;
  isBad = false;
  way = null;
  lyingServer(world, (account, route, answer) =>
    isBad && eves !== null && way !== null && account === world.account('ann')
      ? way(route, answer, eves)
      : answer,
  );
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

type Way = (route: string, answer: never, eve: { chat: Uuid; account: Uuid }) => unknown;
const fail = (): never => {
  throw new ServerRefusal(500, 'internal');
};
const queue =
  (change: object): Way =>
  (route, answer, { chat }) => {
    if (route !== 'GET /chat-queues') return answer;
    const { queues, nextCursor } = answer as Queues;
    return {
      queues: queues.map((one) => (one.chat === chat ? { ...one, ...change } : one)),
      nextCursor,
    };
  };
const envelopes =
  (change: object): Way =>
  (route, answer, { chat }) => {
    if (route !== 'POST /chat-queues/envelopes') return answer;
    const { queues, more } = answer as Fetched;
    const turned = queues.map((one) =>
      one.chat === chat
        ? { ...one, envelopes: one.envelopes.map((each) => ({ ...each, ...change })) }
        : one,
    );
    return { queues: turned, more };
  };
const lists =
  (change: object): Way =>
  (route, answer, { account }) => {
    if (route !== 'POST /chat-identities') return answer;
    const all = (answer as Lists).lists;
    return { lists: all.map((one) => (one.account === account ? { ...one, ...change } : one)) };
  };

const WAYS: Record<string, Way> = {
  'an epoch no chat can have': queue({ epoch: 2 ** 53 }),
  'a period no chat can have': queue({ period: 2 ** 53 }),
  'a head that is no number': queue({ head: 'nine' }),
  'a kind nobody knows': queue({ kind: 'crowd' }),
  'a list of chats that fails': (route, answer) => (route === 'GET /chat-queues' ? fail() : answer),
  'a place that is no place': envelopes({ place: 1.5 }),
  'a place far ahead': envelopes({ place: 2 ** 52 }),
  'an epoch of a text no chat can have': envelopes({ epoch: 2 ** 53 }),
  'bytes that are none': envelopes({ bytes: '***' }),
  'a time that is none': envelopes({ createdAt: 'yesterday' }),
  'texts that fail': (route, answer, { chat }) =>
    route === 'POST /chat-queues/envelopes' &&
    (answer as Fetched).queues.some((one) => one.chat === chat)
      ? fail()
      : answer,
  'a list of devices that is none': lists({ entries: ['***'] }),
  'a list of devices longer than any may be': lists({ entries: Array(257).fill('AAAA') }),
  'a list of devices that fails': (route, answer, { account }) =>
    route === 'POST /chat-identities' &&
    (answer as Lists).lists.some((one) => one.account === account)
      ? fail()
      : answer,
  'people who fail': (route, answer, { chat }) =>
    route === `GET /chat-queues/${chat}/people` ? fail() : answer,
  'an invitation that fails': (route, answer, { chat }) =>
    route === `GET /chat-queues/${chat}/invitation` ? fail() : answer,
  'an invitation that is none': (route, answer, { chat }) =>
    route === `GET /chat-queues/${chat}/invitation` ? { welcome: 7 } : answer,
};

async function crowd(hasAccepted: boolean) {
  const ann = await world.device('ann');
  // She is the first one in every list.
  const eve = await world.device('eve');
  const chat = await eve.engine.begin(ann.account);
  if (hasAccepted) {
    await eve.write(chat, 'it is me');
    await world.pass(30);
    await ann.engine.accept(chat);
    await world.pass(60);
  }
  const others: { who: Device; chat: Uuid }[] = [];
  for (let at = 0; at < PEOPLE; at += 1) {
    const who = await world.device(`p${String(at)}`);
    const chat = await ann.engine.begin(who.account);
    await ann.write(chat, 'hello');
    await who.engine.sync();
    await who.engine.accept(chat);
    others.push({ who, chat });
  }
  return { ann, others, eve, chat };
}

describe('one bad chat among twenty good ones', () => {
  it.each(Object.keys(WAYS).flatMap((name) => [[name, false] as const, [name, true] as const]))(
    'does not stop them: %s, accepted: %s',
    async (name, hasAccepted) => {
      const { ann, others, eve, chat } = await crowd(hasAccepted);
      eves = { chat, account: eve.account };
      way = WAYS[name] ?? null;
      isBad = true;
      await eve.write(chat, 'here I am');
      if (hasAccepted) await ann.write(chat, 'to Eve');
      for (const one of others) {
        await one.who.write(one.chat, 'to Ann');
        await ann.write(one.chat, 'from Ann');
      }
      await ann.engine.sync();
      await world.pass(30);
      const missing: string[] = [];
      for (const one of others) {
        if ((await ann.reads(one.chat)).at(-1) === undefined) missing.push('chat');
        if (!(await ann.reads(one.chat)).includes('other: to Ann')) missing.push('to Ann');
        if (!(await one.who.reads(one.chat)).includes('other: from Ann')) missing.push('from Ann');
      }
      expect(missing).toEqual([]);
      // After the application was opened again, without a word from the server, as well.
      world.office.hasFrames = false;
      ann.kill();
      for (const one of others) await one.who.write(one.chat, 'again');
      await ann.open();
      await ann.engine.sync();
      await world.pass(30);
      const last = await Promise.all(others.map(async (one) => (await ann.reads(one.chat)).at(-1)));
      expect(last.filter((line) => line !== 'other: again')).toEqual([]);
      for (const one of others) await ann.write(one.chat, 'so be it');
      await world.pass(30);
      for (const one of others) await one.who.engine.sync();
      const heard = await Promise.all(
        others.map(async (one) => (await one.who.reads(one.chat)).at(-1)),
      );
      expect(heard.filter((line) => line !== 'other: so be it')).toEqual([]);

      // It is not asked for all the time.
      await world.pass(1_800);
      world.office.asked();
      await world.pass(3_600);
      expect(world.office.asked(ann.account).length).toBeLessThan(120);

      // Once the server is well, Eve's texts are there too.
      world.office.hasFrames = true;
      isBad = false;
      await world.pass(3 * 3_600);
      await ann.engine.sync();
      await world.pass(60);
      expect((await ann.reads(chat)).at(hasAccepted ? -2 : -1)).toBe('other: here I am');
    },
  );
});

describe('fifteen bad chats before five good ones', () => {
  it.each(['texts that fail', 'an epoch of a text no chat can have', 'people who fail'])(
    'do not stop them: %s',
    async (name) => {
      const ann = await world.device('ann');
      const bad: { chat: Uuid; account: Uuid }[] = [];
      const begun = async (called: string) => {
        const who = await world.device(called);
        const chat = await who.engine.begin(ann.account);
        await who.write(chat, 'hello');
        await world.pass(30);
        await ann.engine.accept(chat);
        await world.pass(30);
        return { who, chat };
      };
      const eve: { who: Device; chat: Uuid }[] = [];
      for (let at = 0; at < 15; at += 1) eve.push(await begun(`e${String(at)}`));
      const good: { who: Device; chat: Uuid }[] = [];
      for (let at = 0; at < 5; at += 1) good.push(await begun(`p${String(at)}`));
      bad.push(...eve.map(({ who, chat }) => ({ chat, account: who.account })));
      const change = WAYS[name];
      eves = bad[0] ?? null;
      way = (route, answer) =>
        bad.reduce<unknown>((now, one) => change?.(route, now as never, one), answer);
      isBad = true;
      world.office.hasFrames = false;
      for (const { who, chat } of eve) await who.write(chat, 'here I am');
      for (const { who, chat } of eve) await ann.write(chat, `to ${who.name}`);
      for (const { who, chat } of good) await who.write(chat, 'to Ann');
      await ann.engine.sync();
      await world.pass(60);
      const last = await Promise.all(good.map(async ({ chat }) => (await ann.reads(chat)).at(-1)));
      expect(last).toEqual(good.map(() => 'other: to Ann'));
      for (const { chat } of good) await ann.write(chat, 'from Ann');
      await world.pass(60);
      for (const { who, chat } of good) {
        await who.engine.sync();
        expect((await who.reads(chat)).at(-1)).toBe('other: from Ann');
      }
    },
  );
});

describe('a server that fails on everything of a kind', () => {
  it('is not flooded, and what came meanwhile is there soon after it is well', async () => {
    const { ann, others } = await crowd(true);
    world.office.hasFrames = false;
    let isIll = true;
    eves = { chat: '', account: '' };
    way = (route, answer) => (isIll && route === 'POST /chat-queues/envelopes' ? fail() : answer);
    isBad = true;
    for (const one of others) await one.who.write(one.chat, 'to Ann');
    world.office.asked();
    await ann.engine.sync();
    await world.pass(3_600);
    expect(world.office.asked(ann.account).length).toBeLessThan(400);
    isIll = false;
    await world.pass(600);
    const last = await Promise.all(others.map(async (one) => (await ann.reads(one.chat)).at(-1)));
    expect(last).toEqual(others.map(() => 'other: to Ann'));
  });
});

describe('a list of chats with a row that names no chat', () => {
  it('does not make the chats it leaves out count as gone', async () => {
    const { ann, others } = await crowd(false);
    const [first] = others;
    if (first === undefined) return;
    eves = { chat: first.chat, account: first.who.account };
    way = queue({ chat: 7 });
    isBad = true;
    await ann.engine.sync();
    await world.pass(60);
    expect(ann.chat(first.chat)).toMatchObject({ isOver: false, trouble: null });
    isBad = false;
    await ann.write(first.chat, 'still here');
    await world.pass(3_600);
    expect((await first.who.reads(first.chat)).at(-1)).toBe('other: still here');
  });
});
