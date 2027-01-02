import { afterEach, describe, expect, it } from 'vitest';
import { LogOfTests, nameKey } from '../testing/log-of-tests.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { fakeHash, fakeLogState } from '../testing/fake-core.ts';
import { kit } from '../testing/kit.ts';
import { Office } from '../testing/office.ts';
import type { SignedLogStateAnswer, Uuid } from '../types.ts';
import { noteWriter } from './asked.ts';
import { fromBase64Url, toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { PostRequest } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';
import { newChat } from './rows.ts';

// The server keeps a log of keys, and these applications carry its public keys. Honest people see nothing of it, a
// log that says nothing stops nobody, and a server that shows somebody another list than the log is found out.

const MINUTE = 60;
const HOUR = 3_600;
const DAY = 86_400;

let world = new World();
let log = new LogOfTests(world.office.now);
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
  log = new LogOfTests(world.office.now);
});

const device = (name: string, called?: string): Promise<Device> =>
  world.device(name, called, (one) => {
    one.logKeys = log.keys;
  });
/** What the application tells of everybody on the screen. */
async function names(reader: Device, people: readonly Device[]): Promise<void> {
  const shown = people.map(({ account }) => {
    const handle = world.office.handles.get(account) ?? 'nobody';
    return { account, handle, name: handle };
  });
  await chatsOf(reader.engine).sawNames({ people: shown });
}
type Talk = { ann: Device; ben: Device; chat: Uuid };
async function talk(isLogOn = true): Promise<Talk> {
  if (isLogOn) world.office.log = log;
  const [ann, ben] = [await device('ann'), await device('ben')];
  world.office.handles.set(ann.account, 'Ann_Lee');
  world.office.handles.set(ben.account, 'ben');
  await world.pass(5 * MINUTE);
  await names(ann, [ben]);
  await names(ben, [ann]);
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(MINUTE);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(HOUR);
  return { ann, ben, chat };
}
/** Every device is lost, and a new phone begins a new list. */
async function beginsAnew(one: Device): Promise<Device> {
  one.kill();
  const { length } = world.office.people.get(one.account)?.entries ?? [];
  const fresh = await device('ben', 'New phone');
  await fresh.engine.startFresh();
  await world.settled();
  expect(world.office.people.get(one.account)?.entries.length).toBe(length + 1);
  return fresh;
}
/** As applications that are open now and then. */
async function goesBy(seconds: number, ...devices: readonly Device[]): Promise<void> {
  const end = world.office.now + seconds;
  while (world.office.now < end) {
    await world.pass(Math.min(HOUR, end - world.office.now));
    for (const one of devices) if (!one.isOver) await one.engine.sync();
    await world.settled();
  }
}
const view = async (reader: Device, chat: Uuid) => {
  const found = (await chatsOf(reader.engine).list(null)).find(
    (one) => one.chat === reader.engine.kept.chatOf(chat),
  );
  if (found === undefined) throw new Error('This device shows no such chat.');
  return found;
};
const stands = async (reader: Device, chat: Uuid): Promise<boolean> =>
  (await view(reader, chat)).waitsFor.some(({ reason }) => reason === 'log_differs');
const isTagged = async (reader: Device, of: Device): Promise<boolean> => {
  const c = await reader.engine.core.lists.contact(of.account, world.office.now);
  return reader.engine.log.isUnproved(c);
};
async function write(from: Device, to: Device, chat: Uuid, words: string): Promise<void> {
  // A new phone does not know of the yes that was given on the one before.
  if (from.chat(chat).waitsForYes) await from.engine.accept(chat);
  await from.write(chat, words);
  await world.pass(MINUTE);
  await to.engine.sync();
  await world.settled();
  expect(await from.reads(chat)).toContain(`me: ${words}`);
  expect(await to.reads(chat)).toContain(`other: ${words}`);
}
/** A server that answers some requests with a no, or with nothing. */
function refusesWhen(isIt: (request: PostRequest, account: Uuid) => void): void {
  const host = world.office.host.bind(world.office);
  world.office.host = (session) => {
    const own = host(session);
    return {
      ...own,
      request: async (request) => {
        isIt(request, session.account);
        return own.request(request);
      },
    };
  };
}
/** A server that shows one of them only what was there at this moment of somebody else. */
function hides(from: Uuid, of: Uuid): { isHiding: boolean } {
  const state = { isHiding: true };
  const all = (): number => world.office.people.get(of)?.entries.length ?? 0;
  const then = all();
  lyingServer(
    world,
    (account, route, answer: { lists?: { account: Uuid }[]; people?: unknown }) => {
      if (!state.isHiding || account !== from) return answer;
      if (route.startsWith('GET /chat-queues/') && route.endsWith('/people')) {
        const { people } = (answer as {
          people: { account: Uuid; listNumber: number }[];
        } | null) ?? {
          people: [],
        };
        for (const one of people) {
          if (one.account === of) one.listNumber = Math.min(one.listNumber, then);
        }
      }
      if (route === 'POST /chat-identities') {
        for (const one of (answer.lists ?? []) as { account: Uuid; entries: string[] }[]) {
          // The entries after the one that is known here.
          if (one.account === of)
            one.entries = one.entries.slice(0, Math.max(0, then - (all() - one.entries.length)));
        }
      }
      return answer;
    },
  );
  return state;
}

describe('the log of keys while all is well', () => {
  it('shows nothing to anybody for days, and is asked a few times a day', async () => {
    const { ann, ben, chat } = await talk();
    await goesBy(DAY, ann, ben);
    world.office.asked();
    await goesBy(DAY, ann, ben);
    const asked = world.office.asked(ann.account);
    expect(asked.filter((route) => route === 'POST /chat-identities').length).toBeLessThan(4);
    expect(asked.filter((route) => route === 'GET /chat-log/own').length).toBeLessThan(3);
    expect(asked.filter((route) => route === 'GET /chat-log/state').length).toBeLessThan(9);
    await goesBy(5 * DAY, ann, ben);
    await write(ann, ben, chat, 'three');
    await write(ben, ann, chat, 'four');
    for (const [one, other] of [
      [ann, ben],
      [ben, ann],
    ] as const) {
      expect(await stands(one, chat)).toBe(false);
      expect(await isTagged(one, other)).toBe(false);
      expect((await chatsOf(one.engine).device(null)).ownInLog).toBe('fine');
      expect(one.engine.kept.chats.get(chat)?.trouble).toBe(null);
    }
  });

  it('asks for fifty names a day at most, chats of two first', async () => {
    const { ann, ben } = await talk();
    // A group of more people than one day asks for, all of whom this device knows.
    const others: Uuid[] = [];
    for (let at = 0; at < 60; at += 1) others.push((await device(`p${String(at)}`)).account);
    for (const account of others) {
      await ann.write(await ann.engine.begin(account), 'hello');
      await world.pass(10 * MINUTE);
    }
    const asked = new Set<string>();
    lyingServer(
      world,
      (account, route, answer: { lists?: { account: Uuid; proof: unknown }[] }) => {
        if (account !== ann.account || route !== 'POST /chat-identities') return answer;
        for (const one of answer.lists ?? []) if (one.proof !== null) asked.add(one.account);
        return answer;
      },
    );
    await ann.restart();
    const names = async () =>
      ((await ann.engine.kept.get('notes', 'log/today')) as { pairs: number }).pairs;
    for (let hour = 0; hour < 48; hour += 1) {
      await goesBy(HOUR, ann);
      expect(await names()).toBeLessThanOrEqual(CLIENT_PACE.logPairsPerDay);
    }
    for (const account of [...others, ben.account]) expect(asked).toContain(account);
  });
});

describe('the people of a large group', () => {
  /** This device knows their lists. None of them is in a chat of two with Ann. */
  async function group(count: number): Promise<{ ann: Device; people: Uuid[] }> {
    world.office.log = log;
    const people: Uuid[] = [];
    for (let at = 0; at < count; at += 1) people.push((await device(`p${String(at)}`)).account);
    for (const one of world.devices) one.kill();
    const ann = await device('ann');
    await world.pass(5 * MINUTE);
    const { core, kept } = ann.engine;
    for (const account of people) {
      const entries = (world.office.people.get(account)?.entries ?? []).map(
        (entry) => fromBase64Url(entry) ?? new Uint8Array(),
      );
      const given = { account, entries, proof: null, handle: null, now: world.office.now };
      await kept.move(async (move) => move.took(await core.lists.learn(given)));
    }
    await kept.move((move) => {
      const row = newChat(world.newId(), 'group');
      move.putChat({ ...row, people: [ann.account, ...people] });
      return Promise.resolve();
    });
    return { ann, people };
  }
  /** Of each day, whom the log confirmed. */
  function counts(ann: Device): () => Uuid[] {
    let asked: Uuid[] = [];
    lyingServer(
      world,
      (account, route, answer: { lists?: { account: Uuid; proof: unknown }[] }) => {
        if (account === ann.account && route === 'POST /chat-identities')
          for (const one of answer.lists ?? [])
            if (one.proof !== null && one.account !== ann.account) asked.push(one.account);
        return answer;
      },
    );
    return () => {
      const all = asked;
      asked = [];
      return all;
    };
  }

  it('are spread over the days, whoever was asked for the longest ago first', async () => {
    const { ann, people } = await group(70);
    const asked = counts(ann);
    await ann.restart();
    await goesBy(23 * HOUR, ann);
    const first = asked();
    expect(first.length).toBe(CLIENT_PACE.logMembersPerDay);
    await goesBy(2 * HOUR, ann);
    const second = asked();
    expect(second.length).toBeGreaterThanOrEqual(20);
    expect(new Set([...first, ...second]).size).toBe(people.length);
  });

  it('come first when they have written, and leave half of the day to the others', async () => {
    const { ann, people } = await group(130);
    const asked = counts(ann);
    await ann.engine.kept.move(async (move) => {
      for (const account of people.slice(60)) await noteWriter(move, account, world.office.now);
    });
    await ann.restart();
    await goesBy(23 * HOUR, ann);
    const first = asked();
    const writers = first.filter((account) => people.indexOf(account) >= 60);
    expect([first.length, writers.length]).toEqual([50, 25]);
  });
});

describe('a log that says nothing', () => {
  const silences: Record<string, () => void> = {
    'is switched off': () => {
      log.isOn = false;
    },
    'has asked too many': () => {
      log.hasTooMany = true;
    },
    'stands still': () => {
      log.standsSince = world.office.now - 7 * HOUR;
    },
    'gives no proof that holds': () => {
      for (const account of world.office.people.keys()) {
        log.damaged.add(nameKey({ type: 'account', account }));
        log.damaged.add(
          nameKey({ type: 'handle', handle: world.office.handles.get(account) ?? '' }),
        );
      }
    },
    'signs with another key': () => {
      lyingServer(world, (_account, _route, answer: { lists?: { proof: unknown }[] } | null) => {
        for (const one of Array.isArray(answer?.lists) ? answer.lists : []) {
          if (one.proof !== null)
            Object.assign(one.proof as object, { signer: toBase64Url(new Uint8Array(48).fill(9)) });
        }
        return answer;
      });
    },
    'answers nobody': () => {
      const { fault } = world.office;
      world.office.fault = (route, of) => (route.includes('chat-log') ? 'lost' : fault(route, of));
      log.isOn = false;
    },
  };
  it.each(Object.keys(silences))('stops nobody, old or new: %s', async (silence) => {
    const { ann, ben: old, chat } = await talk();
    let ben = old;
    silences[silence]?.();
    await ann.restart();
    await ben.restart();
    await goesBy(3 * DAY, ann, ben);
    await write(ann, ben, chat, 'three');
    const cat = await device('cat');
    const second = await cat.engine.begin(ann.account);
    await cat.write(second, 'hello');
    await world.pass(MINUTE);
    expect(await ann.reads(second)).toEqual(['other: hello']);
    await chatsOf(ann.engine).accept({ chat: ann.shown(second) });
    await write(ann, cat, second, 'hello, too');
    // A new identity goes on as well.
    ben = await beginsAnew(ben);
    await goesBy(2 * DAY, ann, ben, cat);
    await write(ann, ben, chat, 'four');
    await write(ben, ann, chat, 'five');
    expect(await stands(ann, chat)).toBe(false);
    expect(await stands(ben, chat)).toBe(false);
    expect(await isTagged(ann, ben)).toBe(true);
  });

  it.each(Object.keys(silences))(
    'marks whom it confirmed once after two days, and not in an hour: %s',
    async (silence) => {
      const { ann, ben, chat } = await talk();
      hides(ann.account, ben.account);
      silences[silence]?.();
      await ann.restart();
      await ben.engine.places.addPasskey(ben.touch(1));
      for (let hour = 0; hour < 40; hour += 4) {
        await goesBy(4 * HOUR, ann, ben);
        expect(await isTagged(ann, ben)).toBe(false);
      }
      await goesBy(4 * DAY, ann, ben);
      expect(await isTagged(ann, ben)).toBe(true);
      expect(await stands(ann, chat)).toBe(false);
      log.isOn = true;
    },
  );

  it('marks and stops nobody when there is no connection for days', async () => {
    const { ann, ben, chat } = await talk();
    const { fault } = world.office;
    world.office.fault = (route, of) => (of === ann.id ? 'lost' : fault(route, of));
    await ann.restart();
    await goesBy(5 * DAY, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    world.office.fault = fault;
    await goesBy(DAY, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    await write(ann, ben, chat, 'three');
  });

  it('marks and stops nobody when every second request fails', async () => {
    const { ann, ben, chat } = await talk();
    const { fault } = world.office;
    let dice = 7;
    world.office.fault = (route, of) => {
      dice = (dice * 48_271) % 2_147_483_647;
      return of === ann.id && dice % 2 === 0 ? 'lost' : fault(route, of);
    };
    await ann.restart();
    for (let day = 0; day < 12; day += 1) {
      await goesBy(DAY, ann, ben);
      expect([day, await isTagged(ann, ben), await stands(ann, chat)]).toEqual([day, false, false]);
    }
    expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('fine');
  });

  it('marks nobody when the application itself was closed for weeks', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    await goesBy(21 * DAY, ben);
    log.isOn = false;
    await ann.restart();
    await goesBy(6 * HOUR, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    log.isOn = true;
    await goesBy(DAY, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    await write(ann, ben, chat, 'three');
  });

  it('is asked again when it is back, and nothing was shown', async () => {
    const { ann, ben: old, chat } = await talk();
    log.isOn = false;
    const ben = await beginsAnew(old);
    await goesBy(7 * DAY, ann, ben);
    await write(ben, ann, chat, 'three');
    expect(await isTagged(ann, ben)).toBe(true);
    log.isOn = true;
    await goesBy(DAY, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    expect(await stands(ann, chat)).toBe(false);
    expect(ann.chat(chat).trouble).toBe(null);
    expect((await chatsOf(ben.engine).device(null)).ownInLog).toBe('fine');
  });
});

describe('a server that shows somebody another list than the log', () => {
  it('hides a device that was taken off: the chat of two stands, and goes on by itself', async () => {
    const { ann, ben, chat } = await talk();
    const hiding = hides(ann.account, ben.account);
    await ann.restart();
    await goesBy(HOUR, ann);
    // Another change of the list, of which the server says nothing to Ann.
    await ben.engine.places.addPasskey(ben.touch(1));
    await goesBy(DAY + 2 * HOUR, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
    expect(await isTagged(ann, ben)).toBe(true);
    await ann.write(chat, 'not for them');
    await world.pass(HOUR);
    expect(await ben.reads(chat)).not.toContain('other: not for them');
    hiding.isHiding = false;
    await goesBy(4 * HOUR, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    expect(await isTagged(ann, ben)).toBe(false);
    expect(await ben.reads(chat)).toContain('other: not for them');
  });

  it('begins nothing with somebody the log says something else of', async () => {
    world.office.log = log;
    const [ann, ben] = [await device('ann'), await device('ben')];
    await world.pass(HOUR);
    hides(ann.account, ben.account);
    await ann.restart();
    await ben.engine.places.addPasskey(ben.touch(1));
    await world.pass(HOUR);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await world.pass(HOUR);
    expect(await stands(ann, chat)).toBe(true);
    expect([...world.office.chats.values()].map(({ kind }) => kind)).not.toContain('dm');
  });
});

describe('the log of keys and a new identity', () => {
  it('has nothing to say in the minute before it is written', async () => {
    const { ann, ben: old, chat } = await talk();
    log.lag = 30 * MINUTE;
    const ben = await beginsAnew(old);
    await ann.engine.sync();
    await write(ben, ann, chat, 'three');
    await write(ann, ben, chat, 'four');
    await goesBy(DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    expect(await isTagged(ann, ben)).toBe(false);
  });
});

describe('silence about one name alone', () => {
  const ofBen = (ben: Device) => nameKey({ type: 'account', account: ben.account });
  it.each([false, true])(
    'counts after a day, and no longer once the proof is there (damaged: %s)',
    async (isDamaged) => {
      const { ann, ben, chat } = await talk();
      const names = isDamaged ? log.damaged : log.leftOut;
      names.add(ofBen(ben));
      await ann.restart();
      await goesBy(20 * HOUR, ann, ben);
      expect(await stands(ann, chat)).toBe(false);
      await goesBy(36 * HOUR, ann, ben);
      expect(await stands(ann, chat)).toBe(true);
      names.clear();
      await goesBy(4 * HOUR, ann, ben);
      expect(await stands(ann, chat)).toBe(false);
      await write(ann, ben, chat, 'three');
    },
  );

  it('counts as well when the server says nothing for the rest of each round', async () => {
    const { ann, ben, chat } = await talk();
    log.leftOut.add(ofBen(ben));
    let until = 0;
    lyingServer(
      world,
      (account, route, answer: { lists?: { account: Uuid; proof: unknown }[] }) => {
        if (account !== ann.account || route !== 'POST /chat-identities') return answer;
        const lists = answer.lists ?? [];
        if (lists.some((one) => one.account === ben.account))
          until = world.office.now + 50 * MINUTE;
        if (world.office.now <= until) for (const one of lists) one.proof = null;
        return answer;
      },
    );
    await ann.restart();
    await goesBy(3 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
  });

  it('counts when the person is left out of the answer, and the chat goes on', async () => {
    const { ann, ben, chat } = await talk();
    lyingServer(world, (account, route, answer: { lists?: { account: Uuid }[] }) =>
      account === ann.account && route === 'POST /chat-identities'
        ? { ...answer, lists: (answer.lists ?? []).filter((one) => one.account !== ben.account) }
        : answer,
    );
    await ann.restart();
    await goesBy(3 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
  });

  const honest: Record<string, (ann: Device, ben: Device, chat: Uuid) => void> = {
    'blocked and hidden': (ann, ben, chat) => {
      const { fault } = world.office;
      lyingServer(world, (account, route, answer: { lists?: { account: Uuid }[] }) =>
        account === ann.account && route === 'POST /chat-identities'
          ? { ...answer, lists: (answer.lists ?? []).filter((one) => one.account !== ben.account) }
          : answer,
      );
      world.office.fault = (route, of) =>
        of === ann.id && route.endsWith('/people') && ann.engine.kept.chats.has(chat)
          ? new ServerRefusal(404, 'not_found')
          : fault(route, of);
    },
    suspended: (_ann, ben) => {
      world.office.stopped.set(ben.account, { isClosed: false, isSuspended: true });
    },
    closed: (_ann, ben) => {
      world.office.stopped.set(ben.account, { isClosed: true, isSuspended: false });
    },
  };
  it.each(Object.keys(honest))('is no lie when the other one is %s', async (why) => {
    const { ann, ben, chat } = await talk();
    honest[why]?.(ann, ben, chat);
    await ann.restart();
    ben.kill();
    await goesBy(3 * DAY, ann);
    expect(await stands(ann, chat)).toBe(false);
  });
});

describe('an excuse for one name alone', () => {
  /** Ben's proof is left out, and this comes in place of an answer whenever he alone is asked for. */
  function excuses(reader: Device, of: Device, excuse: () => never): void {
    log.leftOut.add(nameKey({ type: 'account', account: of.account }));
    refusesWhen(({ path, body }, account) => {
      if (account !== reader.account || path !== '/chat-identities') return;
      const { people } = body as { people: { account: Uuid }[] };
      if (people.some((one) => one.account === of.account)) excuse();
    });
  }
  /** The server calls him that, and leaves him out. The chat goes on all the same. */
  function calls(reader: Device, of: Device, said: { isClosed: boolean; isSuspended: boolean }) {
    lyingServer(
      world,
      (
        account,
        route,
        answer: { lists?: { account: Uuid }[]; people?: { account: Uuid }[] } | null,
      ) => {
        if (account !== reader.account) return answer;
        if (route === 'POST /chat-identities') {
          const lists = answer?.lists ?? [];
          return { ...answer, lists: lists.filter((one) => one.account !== of.account) };
        }
        for (const one of answer?.people ?? []) {
          if (route.endsWith('/people') && one.account === of.account) Object.assign(one, said);
        }
        return answer;
      },
    );
  }
  const lies: Record<string, (ann: Device, ben: Device) => void> = {
    'too many requests': (ann, ben) => {
      excuses(ann, ben, () => {
        throw new ServerRefusal(429, 'rate_limited', 60);
      });
    },
    'a no': (ann, ben) => {
      excuses(ann, ben, () => {
        throw new ServerRefusal(403, 'forbidden');
      });
    },
    'not now': (ann, ben) => {
      excuses(ann, ben, () => {
        throw new ServerRefusal(503, 'unavailable');
      });
    },
    'a closed account': (ann, ben) => {
      calls(ann, ben, { isClosed: true, isSuspended: false });
    },
    'a suspended account': (ann, ben) => {
      calls(ann, ben, { isClosed: false, isSuspended: true });
    },
  };
  it.each(Object.keys(lies))('hides him for no longer than silence does: %s', async (why) => {
    const { ann, ben, chat } = await talk();
    lies[why]?.(ann, ben);
    await ann.restart();
    for (let day = 0; day < 5; day += 1) {
      await ben.write(chat, `of day ${String(day)}`);
      await goesBy(DAY, ann, ben);
    }
    expect(await isTagged(ann, ben)).toBe(true);
    await ann.write(chat, 'not sent');
    await goesBy(HOUR, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
    expect(await ben.reads(chat)).not.toContain('other: not sent');
  });

  it('leaves the mark on an identity that the log never confirmed', async () => {
    const { ann, ben: old, chat } = await talk();
    log.leftOut.add(nameKey({ type: 'account', account: old.account }));
    const ben = await beginsAnew(old);
    await goesBy(HOUR, ann, ben);
    await write(ann, ben, chat, 'to the new phone');
    await write(ben, ann, chat, 'from the new phone');
    lies['a closed account']?.(ann, ben);
    await ann.restart();
    for (let day = 0; day < 5; day += 1) {
      await ben.write(chat, `of day ${String(day)}`);
      await goesBy(DAY, ann, ben);
    }
    expect(await isTagged(ann, ben)).toBe(true);
  });

  it('ends no look at anybody else, and none at the own name', async () => {
    const { ann, ben } = await talk();
    const cat = await device('cat');
    world.office.handles.set(cat.account, 'cat');
    await names(ann, [cat]);
    await ann.write(await ann.engine.begin(cat.account), 'hello');
    await goesBy(HOUR, ann, ben, cat);
    lies['too many requests']?.(ann, ben);
    await ann.restart();
    const before = world.office.now;
    await goesBy(3 * DAY, ann, ben, cat);
    const { log: said } = await ann.engine.core.lists.contact(cat.account, world.office.now);
    expect(said?.agreedAt).toBeGreaterThan(before + 2 * DAY);
    const own = (await ann.engine.kept.get('notes', 'log/own')) as { at: number };
    expect(own.at).toBeGreaterThan(before + DAY);
  });

  it('is none for somebody who was suspended now and then, and could write in between', async () => {
    const { ann, ben, chat } = await talk();
    for (let time = 0; time < 5; time += 1) {
      world.office.stopped.set(ben.account, { isClosed: false, isSuspended: true });
      log.leftOut.add(nameKey({ type: 'account', account: ben.account }));
      await goesBy(30 * HOUR, ann);
      world.office.stopped.delete(ben.account);
      log.leftOut.clear();
      await goesBy(26 * HOUR, ann, ben);
      await write(ann, ben, chat, `after ${String(time)}`);
      expect(await stands(ann, chat)).toBe(false);
    }
    expect(await isTagged(ann, ben)).toBe(false);
  });
});

describe('the handle on the screen', () => {
  it('may be another one from one day to the next', async () => {
    const { ann, ben, chat } = await talk();
    world.office.handles.set(ben.account, 'Benjamin');
    await goesBy(3 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    await names(ann, [ben]);
    await goesBy(DAY, ann, ben);
    expect(await isTagged(ann, ben)).toBe(false);
    await write(ann, ben, chat, 'three');
  });

  it('is the one that has to be proven, and no other the server names', async () => {
    const { ann, ben, chat } = await talk();
    // The screen says "cat", and the chat is the one with Ben.
    const saysCat = (): Promise<unknown> =>
      chatsOf(ann.engine).sawNames({
        people: [{ account: ben.account, handle: 'cat', name: 'Cat' }],
      });
    world.office.handles.set(world.account('cat'), 'cat');
    for (let hour = 0; hour < 72; hour += 1) {
      await saysCat();
      await goesBy(HOUR, ann, ben);
    }
    expect(await stands(ann, chat)).toBe(true);
  });
});

describe('the log of keys at the way back', () => {
  it('lets a person back when it names the same list', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(HOUR);
    ann.kill();
    const fresh = await device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await goesBy(2 * DAY, fresh, ben);
    await write(fresh, ben, chat, 'three');
    expect(await stands(ben, chat)).toBe(false);
    expect((await chatsOf(fresh.engine).device(null)).ownInLog).toBe('fine');
  });

  it.each([true, false])('with a list and a copy of before, the log on: %s', async (isOn) => {
    const { ann } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(HOUR);
    const before = structuredClone(world.office.people.get(ann.account)?.entries ?? []);
    const copy = structuredClone(world.office.copies.current(ann.account));
    await ann.engine.places.addPasskey(ann.touch(2));
    await world.pass(HOUR);
    ann.kill();
    log.isOn = isOn;
    const person = world.office.people.get(ann.account);
    if (person !== undefined) person.entries = before;
    const now = world.office.copies.current(ann.account);
    if (now === null || copy === null) throw new Error('There is no copy.');
    Object.assign(now, copy);
    const fresh = await device('ann', 'New browser');
    const back = fresh.engine.places.comeBack(fresh.touch(1), null);
    if (isOn) await expect(back).rejects.toMatchObject({ code: 'list_older' });
    else await back;
    expect(world.office.people.get(ann.account)?.entries.length).toBe(
      isOn ? before.length : before.length + 1,
    );
  });
});

describe('a state of the log that a text names', () => {
  /** Ben has asked the log a minute after Ann, and his text names a state she never saw. */
  async function named(): Promise<Talk> {
    const { ann, ben, chat } = await talk();
    await device('cat');
    await world.pass(5 * MINUTE);
    await ben.write(await ben.engine.begin(world.account('cat')), 'hello');
    await ben.write(chat, 'three');
    await ann.engine.sync();
    expect((await ann.engine.core.log.unsettled()).length).toBe(1);
    return { ann, ben, chat };
  }
  const answersStates = (change: (answer: SignedLogStateAnswer) => SignedLogStateAnswer): void => {
    lyingServer(world, (_account, route, answer: SignedLogStateAnswer) =>
      route === 'GET /chat-log/state' ? change(answer) : answer,
    );
  };

  it('is asked for, and nothing is shown', async () => {
    const { ann, chat } = await named();
    await goesBy(DAY, ann);
    expect(await ann.engine.core.log.unsettled()).toEqual([]);
    expect(ann.chat(chat).trouble).toBe(null);
  });

  it('stops a chat of two for good when the log has signed another root of it', async () => {
    const { ann, ben, chat } = await named();
    const { epoch } = log.newest;
    answersStates((answer) => {
      if (answer.state.epoch !== epoch) return answer;
      const { signature, ...signed } = fakeLogState({ epoch, root: fakeHash('two') }, answer.time);
      return { ...signed, signature: toBase64Url(signature) };
    });
    await ann.restart();
    await goesBy(DAY, ann, ben);
    expect(ann.chat(chat).trouble).toBe('other_log');
    expect(await stands(ann, chat)).toBe(true);
    expect(await isTagged(ann, ben)).toBe(true);
    world.office.host = Office.prototype.host.bind(world.office);
    await ann.restart();
    await goesBy(2 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
  });

  it.each([
    [404, 'not_found'],
    [429, 'rate_limited'],
    [503, 'unavailable'],
  ] as const)(
    'stops it after a day when it is kept back with %i, and goes on',
    async (status, code) => {
      const { ann, ben, chat } = await named();
      const { epoch } = log.newest;
      ann.kill();
      await device('dan');
      await world.pass(5 * MINUTE);
      let isKeptBack = true;
      const host = world.office.host.bind(world.office);
      world.office.host = (session) => {
        const own = host(session);
        return {
          ...own,
          request: (request) =>
            isKeptBack &&
            request.path === '/chat-log/state' &&
            request.query['epoch'] === String(epoch)
              ? Promise.reject(new ServerRefusal(status, code))
              : own.request(request),
        };
      };
      await ann.restart();
      await goesBy(20 * HOUR, ann, ben);
      expect(await stands(ann, chat)).toBe(false);
      await goesBy(DAY, ann, ben);
      expect(await stands(ann, chat)).toBe(true);
      isKeptBack = false;
      await goesBy(7 * HOUR, ann, ben);
      expect(await stands(ann, chat)).toBe(false);
      await write(ann, ben, chat, 'four');
    },
  );

  it('is waited for while the log is away, for a week', async () => {
    const { ann, ben, chat } = await named();
    log.isOn = false;
    await goesBy(7 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    log.isOn = true;
    await goesBy(DAY, ann, ben);
    expect(ann.chat(chat).trouble).toBe(null);
    expect(await ann.engine.core.log.unsettled()).toEqual([]);
  });
});

describe('a false identity', () => {
  /** The server writes a list of its own for somebody, with a key of its own. */
  async function falsely(of: Device): Promise<string> {
    const input = { account: of.account, deviceClass: 'web', keep: 'session' } as const;
    const stranger = await kit().cores(900)({ ...input, records: [], log: null });
    await stranger.begin(world.office.now);
    return toBase64Url((await stranger.lists.first(world.office.now)).entry);
  }
  it('that the log never names stops the chat after a day', async () => {
    const { ann, ben, chat } = await talk();
    const entry = await falsely(ben);
    lyingServer(world, (account, route, answer: never) => {
      const given = answer as { lists?: unknown; people?: { account: Uuid }[] } | null;
      if (account !== ann.account || given === null) return answer;
      if (route === 'POST /chat-identities')
        for (const one of given.lists as { account: Uuid; entries: string[] }[])
          if (one.account === ben.account)
            Object.assign(one, { entries: [entry], identity: kit().hashOf(new Uint8Array()) });
      return answer;
    });
    await ann.restart();
    await goesBy(2 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(true);
  });

  it('that the log names is found by the own device of that person', async () => {
    const { ben } = await talk();
    log.write(
      { type: 'account', account: ben.account },
      { type: 'account', identity: fakeHash('a stranger'), number: 1, listHash: fakeHash('one') },
      world.office.now,
    );
    const said = new Set<unknown>();
    for (let hour = 0; hour < 30; hour += 1) {
      await goesBy(HOUR, ben);
      said.add((await chatsOf(ben.engine).device(null)).ownInLog);
    }
    expect(said).toContain('foreign_entry');
  });
});

describe('a history of the own name that the server cuts short', () => {
  /** The log has an older list of this account, and the server says that there is none. */
  async function begunAnew(): Promise<Device> {
    const { ben } = await talk();
    await ben.engine.places.addPasskey(ben.touch(1));
    await world.pass(HOUR);
    ben.kill();
    const older = world.office.people.get(ben.account);
    expect(older).toBeDefined();
    world.office.people.delete(ben.account);
    return device('ben', 'New phone');
  }

  it('is none, and the older list is found once it is whole', async () => {
    log.givesAtMost = 1;
    const fresh = await begunAnew();
    await goesBy(30 * HOUR, fresh);
    expect(await chatsOf(fresh.engine).device(null)).toMatchObject({ hadListAt: null });
    expect((await chatsOf(fresh.engine).device(null)).ownInLog).not.toBe('fine');
    log.givesAtMost = Infinity;
    await goesBy(30 * HOUR, fresh);
    const { hadListAt, ownInLog } = await chatsOf(fresh.engine).device(null);
    expect([hadListAt !== null, ownInLog]).toEqual([true, 'fine']);
  });

  it('hides no stranger between two own entries', async () => {
    log.givesAtMost = 1;
    const { ben } = await talk();
    await goesBy(HOUR, ben);
    const name = { type: 'account', account: ben.account } as const;
    const own = log.valueOf(name);
    const strange = { identity: fakeHash('a stranger'), number: 1, listHash: fakeHash('one') };
    log.write(name, { type: 'account', ...strange }, world.office.now);
    log.write(name, own, world.office.now);
    await goesBy(30 * HOUR, ben);
    expect((await chatsOf(ben.engine).device(null)).ownInLog).not.toBe('fine');
    log.givesAtMost = Infinity;
    const said = new Set<unknown>();
    for (let hour = 0; hour < 30; hour += 1) {
      await goesBy(HOUR, ben);
      said.add((await chatsOf(ben.engine).device(null)).ownInLog);
    }
    expect(said).toContain('foreign_entry');
  });
});

describe('an account that begins its private chats by itself', () => {
  it.each([true, false])(
    'is told that there were devices before (were there: %s)',
    async (were) => {
      const { ann, ben, chat } = await talk();
      await ben.engine.places.addPasskey(ben.touch(1));
      await world.pass(HOUR);
      const of = were ? ben : { account: world.account('cat') };
      if (were) {
        // The server says that it knows none.
        ben.kill();
        world.office.people.delete(ben.account);
      }
      const fresh = await device(were ? 'ben' : 'cat', 'New phone');
      expect(fresh.account).toBe(of.account);
      await goesBy(4 * HOUR, fresh);
      const { hadListAt, ownInLog, state } = await chatsOf(fresh.engine).device(null);
      expect([state, hadListAt !== null, ownInLog]).toEqual(['active', were, 'fine']);
      expect(ann.chat(chat).trouble).toBe(null);
    },
  );
});

describe('the own name', () => {
  it('that the log does not have for days is noticed', async () => {
    const { ann } = await talk();
    log.leftOut.add(nameKey({ type: 'account', account: ann.account }));
    await goesBy(4 * DAY, ann);
    expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('not_there_yet');
  });

  it.each([
    [429, 'rate_limited'],
    [503, 'unavailable'],
    [403, 'forbidden'],
  ] as const)('that the log keeps back with %i is noticed as well', async (status, code) => {
    const { ann } = await talk();
    refusesWhen(({ path }) => {
      if (path === '/chat-log/own') throw new ServerRefusal(status, code);
    });
    await ann.restart();
    await goesBy(4 * DAY, ann);
    expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('not_there_yet');
  });
  it('whose history never holds is noticed', async () => {
    const { ann } = await talk();
    lyingServer(world, (_account, route, answer: { account?: { bytes: string } }) => {
      if (route === 'GET /chat-log/own' && answer.account !== undefined)
        answer.account.bytes = 'AA';
      return answer;
    });
    await ann.restart();
    await goesBy(4 * DAY, ann);
    expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('not_there_yet');
  });

  it('may be half a day behind in a long queue', async () => {
    log.lag = 12 * HOUR;
    const { ann, ben, chat } = await talk();
    await goesBy(3 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    expect(await isTagged(ann, ben)).toBe(false);
    expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('fine');
  });
});
