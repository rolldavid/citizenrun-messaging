import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer, say } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';

// Whatever a text waits for, the device that holds it asks less and less often, and does not encrypt it
// anew: so many encryptions fit into one epoch, and whoever opens a later one has passed over the rest.

type Lists = ProtectedRoutes['POST /chat-identities']['answer'];
type People = NonNullable<ProtectedRoutes['GET /chat-queues/{id}/people']['answer']>;
type Change = (route: string, answer: never) => unknown;

const HOUR = 3_600;
let world = new World();
let change: Change | null = null;
beforeEach(() => {
  world = new World();
  change = null;
  lyingServer(world, (account, route, answer) =>
    change !== null && account === world.account('ann') ? change(route, answer) : answer,
  );
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

type Pair = { ann: Device; ben: Device; chat: Uuid };
async function pair(): Promise<Pair> {
  const ann = await world.device('ann');
  const ben = await world.device('ben');
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(10);
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await world.pass(HOUR);
  return { ann, ben, chat };
}

/** The server says that there is a newer list of Ben, and gives one that no device takes. */
async function falseList({ ben, chat }: Pair, seconds: number, isAlone: boolean): Promise<void> {
  const { office } = world;
  const own = office.people.get(ben.account)?.entries ?? [];
  const forger = await world.openCore({
    account: ben.account,
    deviceClass: 'web',
    keep: 'session',
    records: [],
    log: null,
  });
  await forger.begin(office.now);
  const { entry } = await forger.lists.first(office.now + seconds);
  const entries = isAlone ? [toBase64Url(entry)] : [toBase64Url(entry), ...own];
  // Far above every version there was.
  const newest = 5_000;
  change = (route, answer) => {
    if (route === 'POST /chat-identities') {
      const { lists } = answer as Lists;
      return {
        lists: lists.map((one) => (one.account === ben.account ? { ...one, entries } : one)),
      };
    }
    if (route === `GET /chat-queues/${chat}/people`) {
      const { people, lists } = answer as People;
      const moved = people.map((one) =>
        one.account === ben.account ? { ...one, listNumber: (one.listNumber ?? 0) + 1 } : one,
      );
      return { people: moved, lists: Math.max(lists, newest) };
    }
    return answer;
  };
  const person = office.people.get(ben.account);
  if (person !== undefined) office.people.set(ben.account, { ...person, version: newest });
}
const refuses = (path: RegExp, refusal: () => ServerRefusal) => (): void => {
  world.office.fault = (route) => (path.test(route) ? refusal() : null);
};

/** What each case does to a chat of two in which both have written. */
const CASES: Record<string, (pair: Pair) => Promise<void> | void> = {
  'a list that goes back': (all) => falseList(all, 0, false),
  'a list from days ahead': (all) => falseList(all, 5 * 86_400, true),
  'a list nobody can read': async (all) => {
    await falseList(all, 0, true);
    const inner = change;
    change = (route, answer) =>
      route === 'POST /chat-identities'
        ? { lists: (answer as Lists).lists.map((one) => ({ ...one, entries: ['***'] })) }
        : (inner?.(route, answer) ?? answer);
  },
  'lists that fail': async (all) => {
    await falseList(all, 0, true);
    refuses(/chat-identities/u, () => new ServerRefusal(500, 'internal'))();
  },
  'people who fail': async (all) => {
    await falseList(all, 0, true);
    refuses(/\/people/u, () => new ServerRefusal(500, 'internal'))();
  },
  'a server that always has something newer': refuses(
    /\/texts/u,
    () => new ServerRefusal(409, 'members_changed'),
  ),
  'a request that was not accepted': refuses(
    /\/texts/u,
    () => new ServerRefusal(409, 'request_not_accepted'),
  ),
  'a server that fails on texts': refuses(/\/texts/u, () => new ServerRefusal(500, 'internal')),
  'a server without time': refuses(/\/texts/u, () => new ServerRefusal(429, 'rate_limited')),
  'a server that is closed': refuses(/./u, () => new ServerRefusal(503, 'protected_paused')),
  'no server at all': () => {
    world.office.fault = () => 'lost';
  },
  'an answer that never comes': () => {
    world.office.fault = (route) => (route.includes('/texts') ? 'lost' : null);
  },
};

/** What the first text to somebody can wait for. */
const FIRST: Record<string, () => Promise<unknown>> = {
  'nobody there yet': () => Promise.resolve(),
  'devices without keys': async () => {
    await world.device('ben');
    change = (route, answer) => (route === 'POST /chat-packages' ? { packages: [] } : answer);
  },
  'as many keys as the day has': async () => {
    await world.device('ben');
    refuses(/chat-packages/u, () => new ServerRefusal(429, 'daily_limit_reached', 1))();
  },
  'a list that cannot be read': async () => {
    await world.device('ben');
    change = (route, answer) =>
      route === 'POST /chat-identities'
        ? { lists: (answer as Lists).lists.map((one) => ({ ...one, entries: ['***'] })) }
        : answer;
  },
  'a start that is put off': async () => {
    await world.device('ben');
    refuses(/protected-chats/u, () => new ServerRefusal(429, 'rate_limited', 1))();
  },
  'a start that fails': async () => {
    await world.device('ben');
    refuses(/protected-chats/u, () => new ServerRefusal(500, 'internal'))();
  },
};

/** Requests of one hour, and those of one route that was asked most often. */
function count(who: Device): { all: number; most: number } {
  const byRoute = new Map<string, number>();
  const asked = world.office.asked(who.account);
  for (const route of asked) byRoute.set(route, (byRoute.get(route) ?? 0) + 1);
  return { all: asked.length, most: Math.max(0, ...byRoute.values()) };
}
/** Tries in an hour, once the pauses are as long as they get. */
const longest = Math.max(...CLIENT_PACE.retrySeconds);
const MOST = 2 * (HOUR / longest);

describe('a device with a text that has to wait', () => {
  it.each(Object.keys(CASES))('asks less and less, and seals once: %s', async (name) => {
    const all = await pair();
    const { ann, chat } = all;
    await CASES[name]?.(all);
    world.office.asked();
    const before = ann.calls.get('seal') ?? 0;
    await ann.write(chat, 'three');
    await world.pass(HOUR);
    const first = count(ann);
    await world.pass(6 * HOUR);
    world.office.asked();
    await world.pass(HOUR);
    const later = count(ann);
    expect((ann.calls.get('seal') ?? 0) - before).toBeLessThanOrEqual(1);
    expect(first.most).toBeLessThanOrEqual(2 * MOST);
    expect(later.most).toBeLessThanOrEqual(MOST);
    // It waits, and nothing is said of it that is not so.
    const [text] = await ann.engine.kept.outgoing(chat);
    expect(text).toMatchObject({ content: say('three') });
    expect(['waiting', 'sending', 'not_sent']).toContain(text?.state);
  });

  it.each(Object.keys(FIRST))('does the same with the first text of a chat: %s', async (name) => {
    const ann = await world.device('ann');
    await FIRST[name]?.();
    const chat = await ann.engine.begin(world.account('ben'));
    world.office.asked();
    await ann.write(chat, 'hello');
    await world.pass(HOUR);
    expect(count(ann).most).toBeLessThanOrEqual(2 * MOST);
    await world.pass(6 * HOUR);
    world.office.asked();
    await world.pass(HOUR);
    expect(count(ann).most).toBeLessThanOrEqual(MOST);
    // Once for each beginning. A server that fails may have it and lose it: the next one is another, as
    // long as there are keys for it.
    const beginnings = name === 'a start that fails' ? CLIENT_PACE.keyRequestsPerDay : 2;
    expect(ann.calls.get('seal') ?? 0).toBeLessThanOrEqual(beginnings);
    expect(await ann.reads(chat)).toEqual(['me: hello ...']);
  });

  it('says of whom it cannot confirm the devices, and since when, and that it is over', async () => {
    const all = await pair();
    const { ann, ben, chat } = all;
    const view = async () => (await chatsOf(ann.engine).list(null))[0];
    expect(await view()).toMatchObject({ unconfirmed: null });
    await falseList(all, 0, false);
    await ann.write(chat, 'three');
    await world.pass(60);
    const { unconfirmed } = (await view()) ?? {};
    expect(unconfirmed).toMatchObject({ reason: 'lists_missing', account: ben.account });
    await world.pass(HOUR);
    await ann.restart();
    // It counts from the first time, also after the application was closed.
    expect(await view()).toMatchObject({ unconfirmed });
    change = null;
    ann.news.length = 0;
    await world.pass(HOUR);
    expect(await view()).toMatchObject({ unconfirmed: null });
    expect(ann.news.length).toBeGreaterThan(0);
  });

  it('sends the same envelope when the server takes it after all, and the text comes once', async () => {
    const { ann, ben, chat } = await pair();
    let left = 3;
    world.office.fault = (route) =>
      route.endsWith('/texts') && (left -= 1) >= 0
        ? new ServerRefusal(409, 'members_changed')
        : null;
    const before = ann.calls.get('seal') ?? 0;
    await ann.write(chat, 'three');
    await world.pass(600);
    expect((ann.calls.get('seal') ?? 0) - before).toBe(1);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'other: three']);
    await ann.write(chat, 'four');
    await world.pass(60);
    expect((await ben.reads(chat)).slice(-1)).toEqual(['other: four']);
  });

  it('can throw away a text the server sent back, and nobody misses it', async () => {
    const { ann, ben, chat } = await pair();
    refuses(/\/texts/u, () => new ServerRefusal(409, 'members_changed'))();
    const text = await ann.write(chat, 'three');
    await world.pass(60);
    expect(await ann.engine.discard(text)).toBe(true);
    world.office.fault = () => null;
    await ann.write(chat, 'four');
    await world.pass(600);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'other: four']);
  });
});

describe('a beginning that never has an answer', () => {
  it('is tried less and less often, also when it goes on under another id', async () => {
    const times: number[] = [];
    const ids = new Set<string>();
    const host = world.office.host.bind(world.office);
    world.office.host = (session) => {
      const own = host(session);
      return {
        ...own,
        request: (request) => {
          if (`${request.method} ${request.path}` === 'POST /protected-chats') {
            times.push(world.office.now);
            ids.add((request.body as { chat: Uuid }).chat);
          }
          return own.request(request);
        },
      };
    };
    world.office.fault = (route) => (route === 'POST /protected-chats' ? 'lost' : null);
    await world.device('ann');
    await world.pass(24 * HOUR);
    // It did go on under others.
    expect(ids.size).toBeGreaterThan(3);
    const pauses = times.slice(1).map((time, at) => time - (times[at] ?? 0));
    const longest = CLIENT_PACE.restSeconds.at(-1) ?? 0;
    const first = pauses.findIndex((pause) => pause >= longest);
    expect(first).toBeGreaterThan(0);
    expect(pauses.slice(first).filter((pause) => pause < longest)).toEqual([]);
  });
});
