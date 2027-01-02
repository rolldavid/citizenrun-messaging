import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';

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
const refuse = (): never => {
  throw new ServerRefusal(404, 'not_found');
};
/** The connection ends, each time this is asked. */
const drop = (): never => {
  throw new Error('no connection');
};
const texts =
  (say: () => unknown): Way =>
  (route, answer, { chat }) =>
    route === 'POST /chat-queues/envelopes' &&
    (answer as Fetched).queues.some((one) => one.chat === chat)
      ? say()
      : answer;
const devices =
  (say: () => unknown): Way =>
  (route, answer, { account }) =>
    route === 'POST /chat-identities' &&
    (answer as Lists).lists.some((one) => one.account === account)
      ? say()
      : answer;
/** The answer to one request about her chat alone. */
const about =
  (path: string, say: () => unknown): Way =>
  (route, answer, { chat }) =>
    route === `GET /chat-queues/${chat}/${path}` ? say() : answer;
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
  'texts that fail': texts(fail),
  'texts that are refused': texts(refuse),
  'a list of devices that is none': lists({ entries: ['***'] }),
  'a list of devices longer than any may be': lists({ entries: Array(257).fill('AAAA') }),
  'a list of devices that fails': devices(fail),
  'a list of devices that is refused': devices(refuse),
  'people who fail': about('people', fail),
  'people at whom the connection ends': about('people', drop),
  'texts at which the connection ends': texts(drop),
  'a list of devices at which the connection ends': devices(drop),
  'an invitation at which the connection ends': about('invitation', drop),
  'people who are refused': about('people', refuse),
  'people who are none': about('people', () => ({ people: 7 })),
  'an invitation that fails': about('invitation', fail),
  'an invitation that is refused': about('invitation', refuse),
  'an invitation that is none': about('invitation', () => ({ welcome: 7 })),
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
      // A stranger's chat is tried a few times a day.
      await world.pass(hasAccepted ? 3 * 3_600 : 9 * 3_600);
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

  it('is asked for one row of chats in a round once three rounds have failed', async () => {
    const { ann, others } = await crowd(true);
    world.office.hasFrames = false;
    eves = { chat: '', account: '' };
    const asked = new Map<number, number>();
    way = (route, answer) => {
      if (route !== 'POST /chat-queues/envelopes') return answer;
      asked.set(world.office.now, (asked.get(world.office.now) ?? 0) + 1);
      return fail();
    };
    for (const one of others) await one.who.write(one.chat, 'to Ann');
    isBad = true;
    await ann.engine.sync();
    await world.pass(600);
    // A round in which everything still rested lies between the first two and the next three.
    const later = [...asked.values()].slice(5);
    expect(later.filter((count) => count > CLIENT_PACE.faultsInARow)).toEqual([]);
    expect(asked.size).toBeGreaterThan(6);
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

describe('what the person sees of a chat that cannot be opened', () => {
  const BROKEN = [
    'people who fail',
    'people who are none',
    'people who are refused',
    'people at whom the connection ends',
  ];

  async function stranger(name: string) {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    const eve = await world.device('eve');
    const hers = await eve.engine.begin(ann.account);
    eves = { chat: hers, account: eve.account };
    way = WAYS[name] ?? null;
    isBad = true;
    await eve.write(hers, 'here I am');
    await world.pass(600);
    return { ann, ben, eve, chat, hers };
  }

  it.each(BROKEN)('says so there and nowhere else: %s', async (name) => {
    const { ann, ben, chat, hers } = await stranger(name);
    const chats = chatsOf(ann.engine);
    const list = await chats.list(null);
    expect(list.find((one) => one.chat === hers)).toMatchObject({
      isNotOpened: true,
      isRequest: true,
      other: world.account('eve'),
    });
    expect(list.find((one) => one.chat === chat)).toMatchObject({ isNotOpened: false });
    expect(ann.engine.state).toBe('ready');
    await ann.restart();
    await ben.write(chat, 'still there');
    expect(ann.engine.state).toBe('ready');
    expect((await chatsOf(ann.engine).list(null)).find((one) => one.chat === hers)).toMatchObject({
      isNotOpened: true,
    });
  });

  it.each(['deleted', 'blocked'])('goes when it is %s', async (how) => {
    const { ann, hers } = await stranger('people who fail');
    if (how === 'deleted') await ann.engine.deleteChat(hers);
    else await ann.engine.block(world.account('eve'), true);
    await world.pass(60);
    const isListed = async (): Promise<boolean> =>
      (await chatsOf(ann.engine).list(null)).some((one) => one.chat === hers);
    expect(await isListed()).toBe(false);
    if (how === 'deleted') expect(world.office.chats.get(hers)?.declinedAt).not.toBeNull();
    await ann.restart();
    expect(await isListed()).toBe(false);
  });

  it('is a chat as any other once the server is well', async () => {
    const { ann, hers } = await stranger('people who fail');
    isBad = false;
    await world.pass(9 * 3_600);
    const list = await chatsOf(ann.engine).list(null);
    expect(list.find((one) => one.chat === hers)).toMatchObject({
      isNotOpened: false,
      isRequest: true,
      last: { content: { body: 'here I am' } },
    });
  });

  it.each(BROKEN)('is asked for a few times a day, whatever happens: %s', async (name) => {
    const { ann, eve, hers } = await stranger(name);
    world.office.asked();
    // She writes on, and the application is opened again and again.
    for (let at = 0; at < 24; at += 1) {
      await eve.write(hers, 'and again');
      await ann.restart();
      await world.pass(3_600);
    }
    // Every other chat is one this device is in: only hers is asked about like this.
    const about = world.office.asked(ann.account).filter((route) => route.endsWith('/people'));
    expect(about.length).toBeLessThan(8);
    expect(about.length).toBeGreaterThan(1);
  });
});

describe('a new chat of this person that the server fails on', () => {
  type Say = [string, () => unknown];
  const SAYS: Say[] = [
    ['fails', fail],
    ['is refused', refuse],
    ['makes no sense', () => ({ packages: 7, chat: 7 })],
  ];
  it.each(
    ['POST /chat-packages', 'POST /protected-chats'].flatMap((route) =>
      SAYS.map(([how, say]) => [route, how, say] as const),
    ),
  )('holds up nobody else: %s %s', async (at, _how, say) => {
    const { ann, others } = await crowd(true);
    const zoe = await world.device('zoe');
    const chat = await ann.engine.begin(zoe.account);
    eves = { chat, account: zoe.account };
    way = (route, answer) => (route === at ? say() : answer);
    isBad = true;
    await ann.write(chat, 'to Zoe');
    world.office.hasFrames = false;
    for (const one of others) {
      await one.who.write(one.chat, 'to Ann');
      await ann.write(one.chat, 'from Ann');
    }
    await ann.engine.sync();
    await world.pass(60);
    for (const one of others) {
      await one.who.engine.sync();
      expect(await ann.reads(one.chat)).toContain('other: to Ann');
      expect(await one.who.reads(one.chat)).toContain('other: from Ann');
    }
    expect(ann.engine.state).toBe('ready');
  });
});

describe('the own group', () => {
  it.each(['texts', 'changes', 'reading'])('holds up nobody when it fails: %s', async (what) => {
    const { ann, others } = await crowd(true);
    const own = [...ann.engine.kept.chats.values()].find(({ kind }) => kind === 'own')?.chat ?? '';
    expect(own).not.toBe('');
    eves = { chat: own, account: '' };
    way = (route, answer, { chat }) =>
      route === `POST /chat-queues/${chat}/${what}`
        ? fail()
        : texts(fail)(route, answer, { chat, account: '' });
    isBad = true;
    world.office.hasFrames = false;
    // Each of them has something to tell the own devices.
    for (const one of others) {
      await one.who.write(one.chat, 'to Ann');
      await ann.write(one.chat, 'from Ann');
    }
    await ann.engine.deleteChat(others[0]?.chat ?? '');
    await ann.engine.sync();
    await world.pass(60);
    for (const one of others.slice(1)) {
      await one.who.engine.sync();
      expect(await ann.reads(one.chat)).toContain('other: to Ann');
      expect(await one.who.reads(one.chat)).toContain('other: from Ann');
    }
    expect(ann.engine.state).toBe('ready');
  });
});

describe('the keys of one person', () => {
  const requests = (ann: Device): number =>
    world.office.asked(ann.account).filter((route) => route.includes('/chat-packages')).length;

  it('are asked for a few times a day while there are none, also after the application was opened again', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    world.office.packages.set(ben.id, []);
    const chat = await ann.engine.begin(ben.account);
    world.office.asked();
    await ann.write(chat, 'hello');
    let sum = requests(ann);
    for (let at = 0; at < 46; at += 1) {
      await ann.restart();
      await world.pass(1_800);
      sum += requests(ann);
    }
    // Two devices of one person stay below the 30 a day the server takes.
    expect(sum).toBeLessThanOrEqual(14);
    expect(sum).toBeGreaterThan(8);
    expect(world.office.keyRequests).toEqual([]);
    const waiting = (await ann.engine.kept.outgoing(chat))[0];
    expect(waiting).toMatchObject({ state: 'waiting', waitsFor: { account: ben.account } });
    expect(waiting?.waitsFor?.reason).toMatch(/^keys_/u);
    // The press of the person is one more question, and one only.
    const [text] = await ann.engine.kept.outgoing(chat);
    await ann.engine.sendAgain(text?.message ?? '');
    await world.pass(600);
    expect(requests(ann)).toBe(1);
  });

  it('are waited for without a word when the server counts each question', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const left = world.office.packages.get(ben.id) ?? [];
    world.office.packages.set(ben.id, []);
    let asked = 0;
    world.office.fault = (route) => {
      if (!route.includes('/chat-packages')) return null;
      asked += 1;
      return asked > 3 ? new ServerRefusal(429, 'rate_limited', 7_200) : null;
    };
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(6 * 3_600);
    // Three times until the server names a pause, and then once an hour: no pause it names is longer.
    expect(asked).toBeLessThanOrEqual(3 + (6 * 3_600) / CLIENT_PACE.namedPauseSeconds);
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({ state: 'waiting' });
    world.office.packages.set(ben.id, left);
    world.office.fault = () => null;
    await world.pass(3 * 3_600);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });

  it('are asked for again later that day, and the text goes by itself', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const left = world.office.packages.get(ben.id) ?? [];
    world.office.packages.set(ben.id, []);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(6 * 3_600);
    world.office.packages.set(ben.id, left);
    await world.pass(7 * 3_600);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });

  it('wait, and are never "not sent", when the server gives no more of them', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    world.office.fault = (route) =>
      route.includes('/chat-packages') ? new ServerRefusal(429, 'rate_limited', 7_200) : null;
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(3_600);
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({
      state: 'waiting',
      waitsFor: { reason: 'keys_later', account: ben.account },
    });
    expect(ann.engine.state).toBe('ready');
    world.office.fault = () => null;
    await world.pass(2 * 3_600);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });
});
