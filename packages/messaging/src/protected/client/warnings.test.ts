import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnvelopeAnswer, ProtectedRoutes, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// A server that lies: it withholds a text, turns the order round, gives false keys, brings a former
// device back. It can do so. It cannot do so without a line that says so, and once the line is there,
// nothing the server does takes it away.

type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Fetched = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
type Lie = (account: Uuid, route: string, answer: never) => unknown;

let world = new World();
let lie: Lie | null = null;
beforeEach(() => {
  world = new World();
  lie = null;
  lyingServer(world, (account, route, answer) => lie?.(account, route, answer) ?? answer);
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const rounds = async (...all: Device[]): Promise<void> => {
  for (const one of all) {
    await one.engine.sync();
    await world.settled();
  }
};
async function two() {
  const ann = await world.device('ann');
  const ben = await world.device('ben', 'Old laptop');
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await rounds(ben);
  await ben.engine.accept(chat);
  await world.settled();
  await ben.write(chat, 'two');
  await world.pass(30);
  world.office.hasFrames = false;
  return { ann, ben, chat };
}
/** Somebody is given other envelopes than there are. */
const given =
  (who: Device, change: (one: EnvelopeAnswer) => EnvelopeAnswer): Lie =>
  (account, route, answer) => {
    if (account !== who.account || route !== 'POST /chat-queues/envelopes') return answer;
    const { queues, more } = answer as Fetched;
    return {
      queues: queues.map((one) => ({ ...one, envelopes: one.envelopes.map(change) })),
      more,
    };
  };
const numbersMatch = async (who: Device, person: Uuid): Promise<void> => {
  const chats = chatsOf(who.engine);
  const { code } = await chats.numbers({ person });
  await chats.match({ person, code });
};
const thread = (who: Device, chat: Uuid) =>
  chatsOf(who.engine).thread({ chat: who.shown(chat), before: null, limit: 50 });

describe('a text the server withholds', () => {
  it('leaves a line each time a chat is ended to hide it', async () => {
    const { ann, ben, chat } = await two();
    for (const round of [1, 2, 3]) {
      const n = String(round);
      await ann.write(chat, `${n} I will pay on Friday`);
      await rounds(ben, ann, ben);
      await ann.write(chat, `${n} Do NOT send the money`);
      for (const [id, { kind }] of [...world.office.chats]) {
        if (kind === 'dm') world.office.chats.delete(id);
      }
      await ann.write(chat, `${n} I will explain`);
      await world.pass(60);
      await rounds(ann, ben, ann, ben);
      await ben.engine.accept(chat);
      await rounds(ben);
      await ben.write(chat, `ok ${n}`);
      await rounds(ben, ann, ben);
      const lines = await ben.reads(chat);
      const paid = lines.indexOf(`other: ${n} I will pay on Friday`);
      const explained = lines.indexOf(`other: ${n} I will explain`);
      expect(paid).toBeGreaterThanOrEqual(0);
      expect(explained).toBeGreaterThan(paid);
      expect(lines.slice(paid + 1, explained).some((line) => line.startsWith('('))).toBe(true);
    }
  });

  it('leaves a line when the server puts it under a text of the reader', async () => {
    const { ann, ben, chat } = await two();
    const { envelopes = [] } = world.office.chats.get(chat) ?? {};
    const head = envelopes.at(-1)?.place ?? 0;
    // A text Ben has not read takes this place. It is given to his own, and said to be gone.
    const taken = head + 2;
    let mine: Uuid = '';
    const low = (place: number): number => (place > taken ? place - 1 : place);
    lie = (account, route, answer) => {
      const isBen = account === ben.account;
      if (isBen && route === `POST /chat-queues/${chat}/texts`) {
        return { place: low((answer as { place: number }).place) };
      }
      if (!isBen) return answer;
      if (route === 'GET /chat-queues') {
        const { queues, nextCursor } = answer as Queues;
        return { queues: queues.map((one) => ({ ...one, head: low(one.head) })), nextCursor };
      }
      if (route !== 'POST /chat-queues/envelopes') return answer;
      const { queues, more } = answer as Fetched;
      const turned = queues.map((one) => ({
        ...one,
        head: low(one.head),
        envelopes: one.envelopes.flatMap((each) => {
          if (each.place === taken) return [{ ...each, message: mine, bytes: null }];
          const place = low(each.place);
          const isRead = place <= (ben.chat(chat).status?.place ?? 0);
          return isRead || each.place === taken + 1 ? [] : [{ ...each, place }];
        }),
      }));
      return { queues: turned, more };
    };
    await ann.write(chat, 'About the money');
    await ann.write(chat, 'Do NOT send it');
    mine = await ben.write(chat, 'Shall I send it?');
    await rounds(ben, ann);
    await ann.write(chat, 'As I said. See you');
    await rounds(ben, ann);
    await ben.write(chat, 'Bye');
    await rounds(ann, ben);
    await ann.write(chat, 'Bye you');
    await rounds(ben, ann, ben);
    const lines = await ben.reads(chat);
    expect(lines.some((line) => line.startsWith('('))).toBe(true);
  });

  it('believes no answer that puts an own text above what was read', async () => {
    const { ann, ben, chat } = await two();
    lie = (account, route, answer) =>
      account === ben.account && route === `POST /chat-queues/${chat}/texts`
        ? { place: 1 }
        : answer;
    await ben.write(chat, 'three');
    lie = null;
    await rounds(ben, ann, ben);
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'me: three']);
    expect(await ann.reads(chat)).toEqual(['me: one', 'other: two', 'other: three']);
  });

  const WAYS: Record<string, (one: EnvelopeAnswer) => EnvelopeAnswer> = {
    'as one that is gone': (one) => ({ ...one, message: null, bytes: null }),
    'as the start of this period': (one) => ({
      ...one,
      kind: 'start',
      message: null,
      bytes: null,
    }),
    'as a change of a period before': (one) => ({
      ...one,
      kind: 'change',
      period: 0,
      message: null,
    }),
  };
  it.each(Object.keys(WAYS))('leaves a line: %s', async (name) => {
    const { ann, ben, chat } = await two();
    const victim = await ann.write(chat, 'Do NOT send the money');
    const how = WAYS[name];
    lie = given(ben, (one) => (one.message === victim ? (how?.(one) ?? one) : one));
    await ann.write(chat, 'I will explain on Monday');
    await rounds(ben);
    expect(await ben.reads(chat)).toEqual([
      'other: one',
      'me: two',
      '(missing)',
      'other: I will explain on Monday',
    ]);
    // It is said once.
    await ben.write(chat, 'ok');
    await rounds(ann);
    await ann.write(chat, 'see you');
    await rounds(ben);
    const lines = await ben.reads(chat);
    expect(lines.filter((line) => line === '(missing)')).toHaveLength(1);
  });

  it('leaves a line when it is the first one of a request', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    world.office.hasFrames = false;
    const chat = await ann.engine.begin(ben.account);
    const victim = await ann.write(chat, 'first');
    lie = given(ben, (one) =>
      one.message === victim ? { ...one, kind: 'start', message: null, bytes: null } : one,
    );
    await ann.write(chat, 'second');
    await rounds(ben);
    expect(await ben.reads(chat)).toEqual(['(missing)', 'other: second']);
  });

  it('leaves a line where an own text is said to stand', async () => {
    const { ann, ben, chat } = await two();
    await ann.write(chat, 'About the money');
    const victim = await ann.write(chat, 'Do NOT send it');
    const place = world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0;
    // Ben's own text is said to have the place of hers.
    lie = (account, route, answer) => {
      if (account !== ben.account) return answer;
      if (route.endsWith('/texts')) return { place };
      return given(ben, (one) => (one.message === victim ? { ...one, bytes: null } : one))(
        account,
        route,
        answer,
      );
    };
    world.office.fault = (route) => (route.endsWith('/envelopes') ? 'lost' : null);
    await ben.write(chat, 'three');
    world.office.fault = () => null;
    await world.pass(30);
    await rounds(ben);
    expect(await ben.reads(chat)).toContain('(missing)');
  });

  it('is told on both sides when an empty place hides that the order was turned', async () => {
    const { ann, ben, chat } = await two();
    await ann.write(chat, 'Shall I keep the house?');
    await rounds(ben);
    const at = (world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0) + 1;
    // "Yes" and "sell" change places for Ann, and both devices are given one empty place more.
    const placeFor = (who: Uuid, place: number): number => {
      if (place < at) return place;
      if (who !== ann.account) return place + 1;
      return place === at ? at + 1 : place === at + 1 ? at : place + 1;
    };
    lie = (account, route, answer) => {
      if (route.endsWith('/texts') || route.endsWith('/changes')) {
        return { place: placeFor(account, (answer as { place: number }).place) };
      }
      if (route === 'GET /chat-queues') {
        const { queues, nextCursor } = answer as Queues;
        return { queues: queues.map((one) => ({ ...one, head: one.head + 1 })), nextCursor };
      }
      if (route !== 'POST /chat-queues/envelopes') return answer;
      const known = (account === ann.account ? ann : ben).chat(chat).status?.place ?? 0;
      const empty = account === ann.account ? at + 2 : at;
      const all: EnvelopeAnswer[] = (world.office.chats.get(chat)?.envelopes ?? []).map((one) => ({
        ...one,
        place: placeFor(account, one.place),
        createdAt: new Date(one.at * 1_000).toISOString(),
      }));
      const [any] = all;
      if (any === undefined) return answer;
      all.push({ ...any, place: empty, period: 1, kind: 'start', message: null, bytes: null });
      const envelopes = all.filter(({ place }) => place > known).sort((a, b) => a.place - b.place);
      const { queues, more } = answer as Fetched;
      const head = Math.max(...all.map(({ place }) => place));
      return { queues: queues.map((one) => ({ ...one, head, envelopes })), more };
    };
    await ben.write(chat, 'Yes');
    await ann.write(chat, 'Or shall I sell it?');
    await rounds(ann, ben);
    await ann.write(chat, 'Thanks');
    await rounds(ann, ben);
    await ben.write(chat, 'Bye');
    await rounds(ben, ann);
    const isTold = async (who: Device) =>
      (await who.reads(chat)).includes('(missing)') || who.chat(chat).orderDiffersAt !== null;
    expect([await isTold(ann), await isTold(ben)]).toEqual([true, true]);
  });
});

describe('a chat the server says it does not know any more', () => {
  it('keeps the lines that warn when another one follows it', async () => {
    const { ann, ben, chat } = await two();
    const victim = await ann.write(chat, 'Do NOT send the money');
    lie = given(ben, (one) =>
      one.message === victim ? { ...one, message: null, bytes: null } : one,
    );
    await ann.write(chat, 'I will explain on Monday');
    await rounds(ben);
    const before = await ben.reads(chat);
    expect(before).toContain('(missing)');
    await ben.engine.kept.move((move) => {
      move.changeChat(chat, { orderDiffersAt: 5 });
      return Promise.resolve();
    });
    world.office.chats.delete(chat);
    await ben.write(chat, 'ok');
    await world.pass(30);
    await rounds(ben, ann, ben);
    // Where the old one ended a line says so: what was withheld last has a trace.
    // Ann's texts without an answer went once more by themselves, and the server withholds that one again.
    const late = '(missing)';

    expect(await ben.reads(chat)).toEqual([...before, '(restarted)', 'me: ok', late]);
    const { chat: now } = ben.chat(chat);
    expect(now).not.toBe(chat);
    expect((await thread(ben, chat))?.chat.orderDiffers).toBe(true);
    const lines = (await thread(ben, chat))?.lines ?? [];
    const orders = lines.map(({ order }) => order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(new Set(lines.map(({ key }) => key)).size).toBe(lines.length);

    // The same once more, and then the person's own word takes everything away.
    world.office.chats.delete(now);
    await ben.write(chat, 'still there?');
    await world.pass(30);
    await rounds(ben, ann, ben);
    expect((await ben.reads(chat)).slice(0, before.length)).toEqual(before);
    expect((await thread(ben, chat))?.chat.orderDiffers).toBe(true);
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) });
    expect(await ben.reads(chat)).toEqual([]);
    expect(ben.chat(chat).orderDiffersAt).toBeNull();
  });

  it('takes a text back for the true one when the keys were others in between', async () => {
    const { ann, ben, chat } = await two();
    const secret = await ann.write(chat, 'not this');
    await rounds(ben, ann);
    expect(await ben.reads(chat)).toContain('other: not this');
    // Ben does not hear it before the server has lost the chat. It names keys of its own in his place then,
    // and later his own again.
    ben.kill();
    await ann.engine.remove(chat, secret);
    await world.pass(60);
    world.office.chats.delete(chat);
    const truth = world.office.people.get(ben.account);
    if (truth === undefined) throw new Error('Ben has no list');
    const entries = [...truth.entries];
    const own = await world.device('ben', 'False one');
    await own.engine.startFresh();
    await rounds(ann);
    await ann.write(chat, 'hello');
    await world.pass(60);
    const later = 9_000;
    world.office.people.set(ben.account, { entries, version: later });
    for (const { people } of world.office.chats.values()) {
      if (people.has(ben.account)) people.set(ben.account, later);
    }
    await rounds(ann);
    await ann.write(chat, 'are you there?');
    await world.pass(60);
    await ben.restart();
    for (let hour = 0; hour < 6; hour += 1) {
      await rounds(ann, ben);
      await world.pass(3_600);
    }
    expect((await ann.reads(chat)).filter((line) => line === '(new_keys)')).toHaveLength(2);
    expect(await ben.reads(await ben.engine.begin(ann.account))).not.toContain('other: not this');
  });

  it('sends no text to keys that stand on another list than the one named, and says so', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const truth = world.office.people.get(ben.account);
    if (truth === undefined) throw new Error('Ben has no list');
    const entries = [...truth.entries];
    const name = (list: string[], version: number): void => {
      world.office.people.set(ben.account, { entries: list, version });
      for (const { people } of world.office.chats.values()) {
        if (people.has(ben.account)) people.set(ben.account, version);
      }
    };
    // The server names Ben's device in a list of its own, and hands out what his own device has given.
    const input = { account: ben.account, deviceClass: 'web', keep: 'session' } as const;
    const server = await kit().cores(900)({ ...input, records: [], log: null });
    await server.begin(world.office.now);
    const { entry } = await server.lists.first(world.office.now);
    const forged = kit().forged(entry, ben.account, ben.id);
    name([Buffer.from(forged).toString('base64url')], 8_000);
    const chat = await ann.engine.begin(ben.account);
    const message = await ann.write(chat, 'hello');
    const both = async (hours: number): Promise<void> => {
      for (let hour = 0; hour < hours; hour += 1) {
        await rounds(ann, ben);
        await world.pass(3_600);
      }
    };
    const line = async (): Promise<unknown> => {
      const there = await thread(ann, await ann.engine.begin(ben.account));
      return there?.lines.find((one) => one.type === 'text');
    };
    await both(6);
    expect(await line()).toMatchObject({ message, state: 'refused' });
    expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual([]);
    // With his own list again it goes when she sends it again, once she may ask for keys of his again.
    name(entries, 9_000);
    await both(6);
    expect(await line()).toMatchObject({ message, state: 'refused' });
    await chatsOf(ann.engine).sendAgain({ message });
    expect(await line()).toMatchObject({ message, state: 'waiting' });
    await both(24);
    expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual(['other: hello']);
  });

  it.each([false, true])('says that the keys are others, forgotten: %s', async (isForgotten) => {
    const { ann, ben, chat } = await two();
    await numbersMatch(ann, ben.account);
    // The server has put keys of its own in Ben's place.
    const own = await world.device('ben', 'False one');
    await own.engine.startFresh();
    if (isForgotten) world.office.chats.delete(chat);
    await ann.write(chat, 'my address is ...');
    await world.pass(60);
    await rounds(ann, own, ann);
    const lines = await ann.reads(chat);
    expect(lines).toContain('(new_keys)');
    expect(lines.indexOf('(new_keys)')).toBeLessThan(lines.indexOf('me: my address is ...'));
    expect(lines.indexOf('(new_keys)')).toBeGreaterThan(lines.indexOf('other: two'));
    expect((await thread(ann, chat))?.people[0]?.compared?.stillTrue).toBe(false);
  });

  it('says it also when the new keys were learned while this device had no chat to say it in', async () => {
    const { ann, ben, chat } = await two();
    const own = await world.device('ben', 'False one');
    await own.engine.startFresh();
    // The keys are known here, and the chat still goes by the old ones: the server keeps the change back.
    // The line is gone, as if an earlier version had not written it.
    world.office.fault = (route) => (route.endsWith('/changes') ? 'lost' : null);
    await ann.write(chat, 'my address is ...');
    await world.settled();
    world.office.fault = () => null;
    await ann.engine.kept.move(async (move) => {
      for (const { key, order, line } of await move.lines(chat)) {
        if (line.type === 'new_keys') move.put('texts', key, chat, order, null);
      }
    });
    world.office.chats.delete(chat);
    await ann.write(chat, 'another');
    await world.pass(60);
    await rounds(ann, own, ann);
    expect(ann.chat(chat).chat).not.toBe(chat);
    const lines = await ann.reads(chat);
    expect(lines.filter((line) => line === '(new_keys)')).toHaveLength(1);
    expect(ben.account).toBe(own.account);
  });
});

describe('a former device that begins another chat', () => {
  it.each([true, false])(
    'stays out of the one that had moved on, as a request: %s',
    async (asks) => {
      const { ann, ben: old, chat } = await two();
      const { office } = world;
      const listOf = office.people.get(old.account);
      if (listOf === undefined) throw new Error('Ben has a list.');
      const before = { ...listOf, entries: [...listOf.entries] };
      const fresh = await world.device('ben', 'New phone');
      await fresh.engine.startFresh();
      await ann.write(chat, 'three, for the new phone');
      await world.pass(60);
      await rounds(fresh);
      await fresh.engine.accept(chat);
      await fresh.write(chat, 'this is my new phone');
      expect(await fresh.reads(chat)).toContain('me: this is my new phone');
      await rounds(ann);
      await numbersMatch(ann, old.account);
      const seen = await ann.reads(chat);

      // The server turns back to the list of before, for the old laptop alone, while Ann is not there.
      ann.kill();
      const now = office.people.get(old.account);
      office.people.set(old.account, before);
      office.tied.add(old.id);
      office.chats.delete(chat);
      await old.write(chat, 'It is me, Ben. Please pay into the new account');
      await world.pass(60);
      await rounds(old);
      const second = [...office.chats.values()].find((one) => one.kind === 'dm');
      if (second === undefined || now === undefined) throw new Error('It has begun another one.');
      expect(second.chat).not.toBe(chat);
      office.people.set(old.account, now);
      if (!asks) second.asked = null;

      await ann.open();
      await rounds(ann);
      await world.pass(60);
      await rounds(ann);
      // Nothing of it is shown, and that is said.
      expect(await ann.reads(chat)).toEqual([...seen, '(set_aside)']);
      const list = await chatsOf(ann.engine).list(null);
      expect(list.map((one) => one.chat)).toEqual([chat]);
      expect(ann.engine.setAside.get(second.chat)).toBe('older_lists');
      // It is not asked for again and again.
      await world.pass(60);
      office.asked();
      await rounds(ann, ann, ann);
      expect(office.asked().length).toBeLessThan(5);
      office.asked();
      await rounds(ann, ann, ann);
      expect(office.asked(ann.account).filter((route) => route.includes('invitation'))).toEqual([]);

      // The answer goes by the newest lists: the phone reads it, and the laptop does not.
      await ann.write(chat, 'Which account?');
      await world.pass(60);
      await rounds(ann, old, fresh, ann);
      // The phone's own text had no answer in the chat that was lost: it went once more, behind the others.
      expect((await fresh.reads(second.chat)).slice(-2)).toEqual([
        'other: Which account?',
        'me: this is my new phone',
      ]);
      expect(await old.reads(second.chat)).not.toContain('other: Which account?');
      const lines = await ann.reads(chat);
      expect(lines.slice(0, seen.length)).toEqual(seen);
      expect(lines.at(-1)).toBe('me: Which account?');
      expect(lines.join()).not.toContain('new account');
      expect(await chatsOf(ann.engine).list(null)).toHaveLength(1);
    },
  );
});

describe('two accounts with one name', () => {
  it('is said in the chat', async () => {
    const { ann, ben, chat } = await two();
    const other = await world.device('mallory');
    const theirs = await other.engine.begin(ann.account);
    await other.write(theirs, 'It is me, Ben. New number: ...');
    await rounds(ann);
    const chats = chatsOf(ann.engine);
    const isSaid = async (of: Uuid) =>
      (await chats.thread({ chat: ann.shown(of), before: null, limit: 9 }))?.people[0]?.alsoNamed;
    const sees = (account: Uuid, handle: string, name: string) =>
      chats.sawNames({ people: [{ account, handle, name }] });
    expect(await isSaid(theirs)).toBe(false);
    await sees(ben.account, 'ben', 'Ben Smith');
    await sees(other.account, 'mallory', 'Ben Smith');
    // Many people have the same name. A handle belongs to one account.
    expect(await isSaid(theirs)).toBe(false);
    await sees(other.account, 'Ben', 'Ben Smith');
    expect(await isSaid(theirs)).toBe(true);
    // Whichever of the two was named first here.
    expect(await isSaid(chat)).toBe(true);
    // Also when the first one is called otherwise from now on.
    await sees(ben.account, 'ben2', 'Ben Smith');
    expect(await isSaid(theirs)).toBe(true);
  });
});

describe('a request', () => {
  it('is accepted by the person, and never by the server', async () => {
    const ann = await world.device('ann');
    const other = await world.device('mallory');
    world.office.hasFrames = false;
    lie = (account, route, answer) => {
      if (account !== ann.account || route !== 'GET /chat-queues') return answer;
      const { queues, nextCursor } = answer as Queues;
      return { queues: queues.map((one) => ({ ...one, isRequest: false })), nextCursor };
    };
    const chat = await other.engine.begin(ann.account);
    await other.write(chat, 'hello');
    await rounds(ann, ann);
    const asks = async () => (await chatsOf(ann.engine).list(null))[0]?.isRequest;
    expect(await asks()).toBe(true);
    // Also when the server began to say so later.
    await other.write(chat, 'are you there?');
    await rounds(ann, ann);
    expect(await asks()).toBe(true);
    await ann.engine.accept(chat);
    await world.settled();
    expect(await asks()).toBe(false);
  });
});

describe('a clock that stood a year ahead', () => {
  it('holds up no chat once it is right again', async () => {
    const { ann, ben, chat } = await two();
    const fresh = await world.device('ben', 'New phone');
    await fresh.engine.startFresh();
    const right = world.office.now;
    world.office.fault = (route) =>
      route.endsWith('/changes') ? new ServerRefusal(422, 'not_now') : null;
    world.office.now = right + 365 * 86_400;
    await ann.write(chat, 'written while the clock is wrong');
    expect(ann.chat(chat).refusals?.count).toBeGreaterThan(0);
    ann.kill();
    world.office.now = right + 60;
    world.office.fault = () => null;
    await ann.open();
    await rounds(ann);
    await ann.write(chat, 'the clock is right again');
    await world.pass(600);
    await rounds(ann, fresh);
    expect((await fresh.reads(chat)).at(-1)).toBe('other: the clock is right again');
    expect(ben.account).toBe(fresh.account);
  });
});

describe('a first text from a device that is on no list any more', () => {
  /** Ben writes to Ann from his laptop, and may take it off his list before she reads it. */
  const writes = async (isFormer: boolean) => {
    const ben = await world.device('ben', 'Phone');
    const laptop = await world.device('ben', 'Laptop');
    const { text } = await chatsOf(laptop.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(60);
    const ann = await world.device('ann');
    world.office.hasFrames = false;
    const chat = await laptop.engine.begin(ann.account);
    await laptop.write(chat, 'It is me, Ben');
    await laptop.write(chat, 'on my laptop');
    const { office } = world;
    if (isFormer) {
      await chatsOf(ben.engine).removeDevice({ device: laptop.id });
      expect(office.devicesOf(ben.account)).toEqual([ben.id]);
    }
    await rounds(ann);
    return { ann, ben, chat };
  };
  it('says so once, and the text can be read', async () => {
    const { ann, ben, chat } = await writes(true);
    const first = ['other: It is me, Ben', '(former_device)', 'other: on my laptop'];
    expect(await ann.reads(chat)).toEqual(first);
    expect((await thread(ann, chat))?.lines[1]).toMatchObject({
      type: 'former_device',
      by: ben.account,
    });
    // Once the present ones are in, the line stays at its place and nothing else is marked.
    await ann.engine.accept(chat);
    await ann.write(chat, 'hello');
    await world.pass(60);
    await rounds(ben);
    await ben.write(chat, 'from my phone');
    await rounds(ann);
    expect(await ann.reads(chat)).toEqual([...first, 'me: hello', 'other: from my phone']);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    expect(await ann.reads(chat)).toEqual([]);
  });
  it('says nothing of a device that is on the list', async () => {
    const { ann, chat } = await writes(false);
    expect(await ann.reads(chat)).toEqual(['other: It is me, Ben', 'other: on my laptop']);
  });
});

describe('while protected chats are closed on the server', () => {
  it.each([
    [503, 'protected_paused'],
    [409, 'chat_protected'],
  ])('a text waits as "paused": %s %s', async (status, code) => {
    const { ann, ben, chat } = await two();
    world.office.fault = (route) =>
      route.startsWith('POST') ? new ServerRefusal(status, code) : null;
    world.office.asked();
    await ann.write(chat, 'not another way');
    await world.pass(3_600);
    const lines = (await thread(ann, chat))?.lines ?? [];
    expect(lines.at(-1)).toMatchObject({ state: 'waiting', waitsFor: 'paused', refusal: null });
    expect(world.office.asked(ann.account).filter((route) => !route.includes('/chat-'))).toEqual(
      [],
    );
    world.office.fault = () => null;
    await world.pass(600);
    await rounds(ben);
    expect((await ben.reads(chat)).at(-1)).toBe('other: not another way');
  });
});

describe('a server that names a false place for a word that takes a text back', () => {
  it('has the line where the text is missing, and not below the texts after it', async () => {
    const { ann, ben, chat } = await two();
    const mistake = await ann.write(chat, 'a mistake');
    await rounds(ann, ben, ann);
    // She has not read this one when she takes hers back, and the server says that her word stands there.
    await ben.write(chat, 'left out');
    await rounds(ben);
    const at = ben.chat(chat).status?.place ?? 0;
    expect(ann.chat(chat).status?.place).toBe(at - 1);
    let isSaid = false;
    lie = (account, route) => {
      if (isSaid || account !== ann.account || !route.endsWith('/texts')) return undefined;
      isSaid = true;
      return { place: at };
    };
    await ann.engine.remove(chat, mistake);
    await rounds(ben);
    await ben.write(chat, 'after it');
    await rounds(ben, ann, ann);
    expect(isSaid).toBe(true);
    const lines = (await ann.engine.kept.lines(chat)).map(({ line }) => line);
    const below = lines.slice(lines.findIndex(({ place }) => place !== null && place >= at));
    expect(below[0]).toMatchObject({ type: 'missing', place: at });
    expect(lines.filter(({ type }) => type === 'unreadable')).toEqual([]);
    expect(await ann.reads(chat)).toContain('other: after it');
  });
});
