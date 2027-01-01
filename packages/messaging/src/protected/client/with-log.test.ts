import { afterEach, describe, expect, it } from 'vitest';
import { LogOfTests, nameKey } from '../testing/log-of-tests.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';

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
const isTagged = async (reader: Device, of: Device): Promise<boolean> =>
  reader.engine.isUnproved(await reader.engine.core.lists.contact(of.account, world.office.now));
async function write(from: Device, to: Device, chat: Uuid, words: string): Promise<void> {
  await from.write(chat, words);
  await world.pass(MINUTE);
  await to.engine.sync();
  await world.settled();
  expect(await from.reads(chat)).toContain(`me: ${words}`);
  expect(await to.reads(chat)).toContain(`other: ${words}`);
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
    const { ann, chat } = await talk();
    const row = ann.chat(chat);
    // A group of more people than one day asks for, all of whom this device knows.
    const others: Uuid[] = [];
    for (let at = 0; at < 60; at += 1) others.push((await device(`p${String(at)}`)).account);
    await ann.engine.kept.move(async () => undefined);
    for (const account of others) await ann.engine.begin(account).catch(() => undefined);
    expect(row.people.length).toBe(2);
    await goesBy(DAY, ann);
    const asked: string[][] = [];
    const host = world.office.host.bind(world.office);
    world.office.host = (session) => {
      const own = host(session);
      return {
        ...own,
        request: (request) => {
          const { body } = request as { body: { proofs?: boolean; people?: { account: Uuid }[] } };
          if (session.account === ann.account && body?.proofs === true)
            asked.push((body.people ?? []).map(({ account }) => account));
          return own.request(request);
        },
      };
    };
    await ann.restart();
    await goesBy(DAY - HOUR, ann);
    const names = new Set(asked.flat().filter((account) => account !== ann.account));
    expect(names.size).toBeLessThanOrEqual(CLIENT_PACE.logNamesPerDay);
    expect(names.size).toBeGreaterThan(30);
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
        for (const one of answer?.lists ?? []) {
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
    const { ann, ben, chat } = await talk();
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
    await ben.engine.startFresh();
    await goesBy(2 * DAY, ann, ben, cat);
    await write(ann, ben, chat, 'four');
    await write(ben, ann, chat, 'five');
    expect(await stands(ann, chat)).toBe(false);
    expect(await stands(ben, chat)).toBe(false);
    expect(await isTagged(ann, ben)).toBe(true);
  });

  it('is asked again when it is back, and nothing was shown', async () => {
    const { ann, ben, chat } = await talk();
    log.isOn = false;
    await ben.engine.startFresh();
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
    await ben.engine.startFresh();
    await goesBy(DAY, ann, ben);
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
    await ben.engine.places.addPasskey(ben.touch(1));
    await world.pass(HOUR);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await world.pass(HOUR);
    expect(await stands(ann, chat)).toBe(true);
    expect(world.office.chats.size).toBe(0);
  });
});

describe('the log of keys and a new identity', () => {
  it('has nothing to say in the minute before it is written', async () => {
    const { ann, ben, chat } = await talk();
    log.lag = 30 * MINUTE;
    await ben.engine.startFresh();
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
      world.office.stopped.set(ben.account, { isClosed: true });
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
    const saysCat = (): Promise<void> =>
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
    const copy = structuredClone(world.office.copies.state?.());
    await ann.engine.places.addPasskey(ann.touch(2));
    await world.pass(HOUR);
    ann.kill();
    expect(copy).toBe(undefined);
    log.isOn = isOn;
    const person = world.office.people.get(ann.account);
    if (person !== undefined) person.entries = before;
    const fresh = await device('ann', 'New browser');
    const back = fresh.engine.places.comeBack(fresh.touch(1), null);
    if (isOn) await expect(back).rejects.toMatchObject({ code: 'list_older' });
    else await back;
    expect(world.office.people.get(ann.account)?.entries.length).toBe(
      isOn ? before.length : before.length + 1,
    );
  });
});

describe('two people who were shown different logs', () => {
  it('stand for good once the server has signed two roots of one epoch', async () => {
    const { ann, ben, chat } = await talk();
    const other = new LogOfTests(world.office.now, 'the log');
    void other;
    lyingServer(world, (account, route, answer: { state?: { root: string } } | null) => {
      if (account === ann.account && route.startsWith('GET /chat-log/state') && answer?.state)
        answer.state.root = toBase64Url(new Uint8Array(32).fill(1));
      return answer;
    });
    await ben.write(chat, 'three');
    await goesBy(2 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
  });

  it('do not count a log that is away for a week as another one', async () => {
    const { ann, ben, chat } = await talk();
    await ben.engine.startFresh();
    await world.pass(2 * MINUTE);
    await ben.engine.sync();
    await ben.write(chat, 'three');
    log.isOn = false;
    await goesBy(7 * DAY, ann, ben);
    expect(await stands(ann, chat)).toBe(false);
    log.isOn = true;
    await goesBy(DAY, ann, ben);
    expect(ann.chat(chat).trouble).toBe(null);
  });
});
