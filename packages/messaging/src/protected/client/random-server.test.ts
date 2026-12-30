import { describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { Line } from './rows.ts';
import { StoreError } from './store.ts';

// Two people write to each other over a server that lies at random, among strangers, and is honest again in
// the end. Nobody knows beforehand what goes wrong: the rules below hold after every run. A run is told by
// its seed alone. More of them: PROTECTED_SEEDS=1000:500 runs five hundred from the thousandth on.
//
// Every third seed has a server that never lies and is only bad: answers are lost or late, it is
// overloaded, it forgets a chat. The devices are bad too: their disk is full, or the page ends in the middle
// of its work and another one goes on. There nobody has to press anything, and every text arrives once.
//
// No device ever takes a person for accepted whom its owner did not accept under that person's own name, as
// the group proves it. "Accept" in a chat that has not opened yet, under a name only the server gave, counts
// for nobody: under the true name the chat is a request again, nothing of the reader goes there, and the
// server has learned no more than that the chat was accepted, which it could have claimed anyway.

type Fetched = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Packages = ProtectedRoutes['POST /chat-packages']['answer'];
type Random = { (below: number): number; of: <T>(all: readonly T[]) => T };

const MINUTE = 60;
const DAY = 86_400;
const [FROM = 1, COUNT = 50] = (process.env['PROTECTED_SEEDS'] ?? '')
  .split(':')
  .map(Number)
  .filter(Boolean);

/** The same numbers for the same seed. */
function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  const next = (below: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
  const of = <T>(all: readonly T[]): T => {
    const one = all[next(all.length)];
    if (one === undefined) throw new Error('nothing to take from');
    return one;
  };
  return Object.assign(next, { of });
}

/** What a server can do to an answer that brings envelopes. */
const ENVELOPES: Record<string, (random: Random, answer: Fetched) => Fetched> = {
  leaves_out: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: one.envelopes.filter(() => random(3) > 0),
    })),
  }),
  leaves_out_the_end: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: one.envelopes.slice(0, random(one.envelopes.length + 1)),
    })),
  }),
  repeats: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: one.envelopes.flatMap((each) => (random(2) === 0 ? [each, each] : [each])),
    })),
  }),
  gives_others: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: one.envelopes.map((each) => ({ ...each, bytes: random.of(one.envelopes).bytes })),
    })),
  }),
  empties: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: one.envelopes.map((each) =>
        random(2) === 0 ? { ...each, bytes: random.of([null, '', 'AAAA', '***']) } : each,
      ),
    })),
  }),
  mixes_chats: (_random, answer) => ({
    ...answer,
    queues: answer.queues.map((one, at) => ({
      ...one,
      envelopes: answer.queues[(at + 1) % answer.queues.length]?.envelopes ?? [],
    })),
  }),
  has_nothing: (_random, answer) => ({ ...answer, queues: [] }),
};
const QUEUES: Record<string, (random: Random, answer: Queues) => Queues> = {
  forgets_some: (random, answer) => ({
    ...answer,
    queues: answer.queues.filter(() => random(2) === 0),
  }),
  turns_requests: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({ ...one, isRequest: random(2) === 0 })),
  }),
  names_others: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({ ...one, person: random.of(answer.queues).person })),
  }),
  brings_nobody_in: (_random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({ ...one, invitedAt: null })),
  }),
  miscounts: (random, answer) => ({
    ...answer,
    queues: answer.queues.map((one) => ({ ...one, head: Math.max(0, one.head + random(9) - 4) })),
  }),
};
/** What a server can do to an answer that brings keys: each stands under a name that is not its own. */
const PACKAGES: Record<string, (random: Random, answer: Packages, seen: Packages) => Packages> = {
  // The keys of another device under the id that was asked for.
  gives_others: (random, { packages }, seen) => ({
    packages: packages.map((one) => ({ ...one, package: random.of(seen.packages).package })),
  }),
  // The keys that were asked for under the id of another device.
  names_others: (random, { packages }, seen) => ({
    packages: packages.map((one) => ({ ...random.of(seen.packages), package: one.package })),
  }),
  repeats: (_random, { packages }) => ({ packages: [...packages, ...packages] }),
};
const REFUSALS = [
  [404, 'not_found'],
  [409, 'epoch_over'],
  [409, 'members_changed'],
  [409, 'state_old'],
  [403, 'device_not_active'],
  [403, 'device_not_in_chat'],
  [422, 'id_out_of_window'],
  [429, 'rate_limited'],
  [500, 'internal'],
  [503, 'protected_paused'],
] as const;

const isText = (line: Line) => line.type === 'text';
const WARNS = ['missing', 'unreadable', 'restarted', 'set_aside', 'new_keys', 'former_device'];

const HONEST = {
  envelopes: null,
  queues: null,
  packages: null,
  invitation: false,
  place: 0,
  faults: 0,
  to: null,
};
/** Refusals that say nothing of the request itself. */
const TROUBLES = [
  [429, 'rate_limited'],
  [500, 'internal'],
  [503, 'protected_paused'],
] as const;

/** How many runs ended with somebody who had to press "Send again". */
let pressed = 0;

async function run(seed: number, story: string[]): Promise<void> {
  const random = randomFrom(seed);
  const isTrue = seed % 3 === 0;
  const world = new World();
  const { office } = world;
  const lies: {
    envelopes: string | null;
    queues: string | null;
    packages: string | null;
    invitation: boolean;
    place: number;
    faults: number;
    /** Whom it lies to; null: to both. */
    to: Uuid | null;
  } = { ...HONEST };
  const packages: Packages = { packages: [] };
  const invitations: unknown[] = [];
  lyingServer(world, (account, route, answer) => {
    if (route === 'POST /chat-packages') {
      const { packages: some } = answer as Packages;
      packages.packages = [...packages.packages, ...some].slice(-6);
    }
    if (route.endsWith('/invitation')) invitations.push(answer);
    if (lies.to !== null && account !== lies.to) return answer;
    if (route === 'POST /chat-packages' && lies.packages !== null && packages.packages.length > 0) {
      return PACKAGES[lies.packages]?.(random, answer, packages) ?? answer;
    }
    // The invitation of another chat, or of another person, at the place that was asked for.
    if (route.endsWith('/invitation') && lies.invitation) {
      return { ...(random.of(invitations) as object), place: (answer as { place: number }).place };
    }
    if (route === 'POST /chat-queues/envelopes' && lies.envelopes !== null) {
      return ENVELOPES[lies.envelopes]?.(random, answer) ?? answer;
    }
    if (route === 'GET /chat-queues' && lies.queues !== null) {
      return QUEUES[lies.queues]?.(random, answer) ?? answer;
    }
    if (route.endsWith('/texts') && lies.place !== 0) {
      return { place: Math.max(1, (answer as { place: number }).place + lies.place) };
    }
    return answer;
  });
  office.fault = () => {
    if (lies.faults === 0 || random(100) >= lies.faults) return null;
    const kind = random(3);
    if (kind < 2) return kind === 0 ? 'lost' : isTrue && random(4) === 0 ? 'silent' : 'unanswered';
    const [status, code] = random.of(isTrue ? TROUBLES : REFUSALS);
    return new ServerRefusal(status, code, status === 429 ? 1 + random(30) : null);
  };

  // Requests of the two pass each other on the way, there and back.
  office.onItsWay = async () => {
    for (let turns = random(3) === 0 ? random(400) : 0; turns > 0; turns -= 1)
      await Promise.resolve();
  };

  const forgotten: Parameters<typeof office.chats.set>[] = [];
  // Whom each of them has said yes to: by "Accept", or by a first text to somebody who does not ask on the
  // screen. This run keeps it by itself, and holds the client to it.
  const yes = new Set<string>();
  const yesOf = (account: Uuid, person: Uuid): string => `${account} to ${person}`;
  /** Said to a chat of which only the server had told whose it is. */
  const unopened = new Set<string>();
  const unasked: string[] = [];
  /** Who is in a chat of two with this one, whatever the server says of it. */
  const trulyIn = (chat: Uuid | undefined, account: Uuid): Uuid | undefined => {
    const [, there] = [...office.chats, ...forgotten].find(([id]) => id === chat) ?? [];
    return there?.kind === 'dm' && there.people.has(account)
      ? [...there.people.keys()].find((one) => one !== account)
      : undefined;
  };
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    const { account } = session;
    const isTold = (what: string, chat: Uuid | undefined): void => {
      const person = trulyIn(chat, account);
      if (what === 'accept' && unopened.has(`${account} in ${String(chat)}`)) return;
      if (person !== undefined && !yes.has(yesOf(account, person))) {
        unasked.push(`${what} for ${yesOf(account, person)}`);
      }
    };
    return {
      ...own,
      request: (request) => {
        const { method, path } = request;
        const [, chat] = /^\/chat-queues\/([^/]+)\/read$/.exec(path) ?? [];
        if (method === 'POST' && chat !== undefined) isTold('seen', chat);
        return own.request(request);
      },
      accept: (conversation, chat) => {
        isTold('accept', chat);
        return own.accept(conversation, chat);
      },
    };
  };

  const ann = await world.device('ann');
  const ben = await world.device('ben');
  const both = [ann, ben] as const;
  const other = (who: Device): Device => (who === ann ? ben : ann);
  const strangers: Device[] = [];
  const written = new Map<Device, string[]>([
    [ann, []],
    [ben, []],
  ]);
  const chatOf = (who: Device): Promise<Uuid> => who.engine.begin(other(who).account);
  const maybe = new Set<string>();
  const idsOf = new Map<string, Uuid[]>();
  const warnings = new Map(both.map((who) => [who, 0]));
  let count = 0;
  /** Nothing of somebody this person has not said yes to is on the screen but as a request. */
  const holdsRequests = async (who: Device): Promise<void> => {
    for (const { other: person, isRequest, last, chat } of await chatsOf(who.engine).list(null)) {
      if (person === null || last === null || yes.has(yesOf(who.account, person))) continue;
      expect([person, isRequest]).toEqual([person, true]);
      // They look at it. That is told to nobody.
      await who.engine.markRead(chat, 10_000);
      await world.settled();
    }
    expect(unasked).toEqual([]);
    // No device ever takes a person for accepted whom its owner did not accept under that person's own name.
    const taken = [...who.engine.kept.chats.values()].flatMap((row) => {
      const person = trulyIn(row.chat, who.account);
      if (row.status === null || person === undefined) return [];
      const isTaken = row.isAccepted || !row.waitsForYes || row.status.state === 'active';
      return isTaken && !yes.has(yesOf(who.account, person)) ? [yesOf(who.account, person)] : [];
    });
    expect(taken).toEqual([]);
  };
  /** Whoever writes to somebody who does not ask on the screen says yes. */
  const writesTo = async (who: Device): Promise<void> => {
    const { account } = other(who);
    const list = who.isOver ? [] : await chatsOf(who.engine).list(null);
    const isAsking = list.some((one) => one.other === account && one.isRequest);
    if (!isAsking) yes.add(yesOf(who.account, account));
  };
  const write = async (who: Device, word = 'text'): Promise<string> => {
    count += 1;
    await writesTo(who);
    const body = `${word} ${String(count)} of ${who === ann ? 'Ann' : 'Ben'}`;
    if (!isTrue) {
      written.get(who)?.push(body);
      idsOf.set(body, [await who.write(await chatOf(who), body)]);
      return body;
    }
    // Without an answer the field keeps the words, and nobody knows yet whether the text was taken.
    maybe.add(body);
    const { engine } = who;
    void (async () => {
      const chat = await engine.begin(other(who).account);
      const message = world.newMessage();
      idsOf.set(body, [message]);
      await engine.send({ chat, message, content: { t: 'text', body, files: [] } });
      written.get(who)?.push(body);
      maybe.delete(body);
    })().catch(() => undefined);
    await world.settled();
    return body;
  };
  /** People say yes to each other, and to nobody else. */
  const accept = async (who: Device): Promise<void> => {
    for (const { chat, other: person, isRequest } of await chatsOf(who.engine).list(null)) {
      if (isRequest && person === other(who).account) {
        // Of a chat this device could not open yet only the server has said who asks. The yes is said in that
        // very chat, and the server hears it: it learns nothing it could not have claimed. Under a name that
        // is not theirs it counts for nobody, neither for the one who was named nor for the one who asks.
        const truly = trulyIn(chat, who.account);
        if (truly === undefined || truly === person) yes.add(yesOf(who.account, person));
        const { chats } = who.engine.kept;
        if (chats.get(chat)?.status == null) unopened.add(`${who.account} in ${chat}`);
        await who.engine.accept(chat).catch(() => undefined);
      }
    }
  };
  /** In every chat with that person: a server that names two of them at once takes nothing away by it. */
  const warned = async (who: Device): Promise<number> => {
    const person = other(who).account;
    let count = 0;
    for (const { chat, people } of [...who.engine.kept.chats.values()]) {
      if (!people.includes(person)) continue;
      count += (await who.lines(chat)).filter(({ type }) => WARNS.includes(type)).length;
    }
    return count;
  };

  // What people take back, send again, delete and discard, and what must hold of it on every step.
  type Shown = { body: string; message: Uuid; isOwn: boolean; state: string; mayBeUnread: boolean };
  const shown = async (
    who: Device,
    of?: Uuid,
  ): Promise<{ texts: Shown[]; orderDiffers: boolean }> => {
    const asked = { chat: of ?? (await chatOf(who)), before: null, limit: 500 };
    const thread = await chatsOf(who.engine).thread(asked);
    const texts = (thread?.lines ?? []).flatMap((line) => {
      if (line.type !== 'text') return [];
      const { message, isOwn, state, mayBeUnread, content } = line;
      const body = content?.t === 'text' ? (content.body ?? '') : '';
      return [{ body, message, isOwn, state, mayBeUnread }];
    });
    return { texts, orderDiffers: thread?.chat.orderDiffers === true };
  };
  /** Taken back by its author: under each of its ids. */
  const takenBack = new Set<string>();
  /** The word of it has arrived there: the text is never on that screen again. */
  const heardOf = new Map(both.map((who) => [who, new Set<string>()]));
  /** Sent once more by the person, so it may stand there twice, and lower down. */
  const again = new Set<string>();
  /** Not on the other one's screen for a reason: discarded, or deleted there with the conversation. */
  const excused = new Map(both.map((who) => [who, new Set<string>()]));
  const deleted = new Map(both.map((who) => [who, new Set<string>()]));
  const some = async (who: Device, which: (one: Shown) => boolean): Promise<Shown | null> => {
    if (who.isOver) return null;
    const all = (await shown(who)).texts.filter((one) => one.body !== '' && which(one));
    return all.length === 0 ? null : random.of(all);
  };
  const DEEDS: Record<string, (who: Device) => Promise<void>> = {
    'takes a text back': async (who) => {
      const one = await some(who, ({ isOwn, state }) => isOwn && state === 'sent');
      if (one === null) return;
      // Without an answer nobody knows yet whether it was taken.
      await who.engine.remove(await chatOf(who), one.message);
      takenBack.add(one.body);
    },
    'sends a text again': async (who) => {
      const isWaiting = ['ask_again', 'refused'];
      const one = await some(
        who,
        ({ isOwn, state, mayBeUnread }) => isOwn && (mayBeUnread || isWaiting.includes(state)),
      );
      if (one === null || takenBack.has(one.body)) return;
      again.add(one.body);
      await who.engine.sendAgain(one.message);
    },
    'discards a text': async (who) => {
      const isWaiting = ['ask_again', 'refused', 'waiting', 'not_sent', 'sending'];
      const one = await some(who, ({ isOwn, state }) => isOwn && isWaiting.includes(state));
      if (one === null || !(await who.engine.discard(one.message))) return;
      written.set(
        who,
        (written.get(who) ?? []).filter((body) => body !== one.body),
      );
      maybe.add(one.body);
    },
    'deletes the conversation': async (who) => {
      const person = other(who);
      const list = who.isOver ? [] : await chatsOf(who.engine).list(null);
      const theirs = list.filter((one) => one.other === person.account);
      // Never a request: to delete one is to decline it, and what follows goes by other rules.
      const [there] = theirs;
      if (there === undefined || theirs.some(({ isRequest }) => isRequest)) return;
      const before = await shown(who, there.chat);
      // What the other one wrote so far may be deleted with it, and what was not sent yet goes as well.
      for (const body of bodiesOf(person)) excused.get(who)?.add(body);
      for (const body of bodiesOf(who)) excused.get(person)?.add(body);
      written.set(who, []);
      for (const body of bodiesOf(who)) maybe.add(body);
      await who.engine.deleteChat(there.chat);
      for (const { body } of before.texts) if (body !== '') deleted.get(who)?.add(body);
      warnings.set(who, 0);
    },
  };
  /** Every text this one has written so far. */
  const bodiesOf = (who: Device): string[] => {
    const name = who === ann ? 'Ann' : 'Ben';
    const words = ['text', 'last'];
    return Array.from({ length: count }, (_, at) => String(at + 1)).flatMap((number) =>
      words.map((word) => `${word} ${number} of ${name}`),
    );
  };
  const holdsWords = async (who: Device): Promise<void> => {
    const { texts, orderDiffers } = await shown(who);
    const heard = heardOf.get(who);
    const theirs = texts.filter(({ isOwn }) => !isOwn);
    expect(theirs.filter(({ body }) => heard?.has(body)).map(({ body }) => body)).toEqual([]);
    const gone = theirs.filter(({ state }) => state === 'removed').map(({ message }) => message);
    for (const body of takenBack) {
      const isTheirs = body.endsWith(who === ann ? 'Ben' : 'Ann');
      const ids = idsOf.get(body) ?? [];
      if (isTheirs && !again.has(body) && ids.some((id) => gone.includes(id))) heard?.add(body);
    }
    const back = texts.filter(({ body }) => deleted.get(who)?.has(body) && !again.has(body));
    expect(back.map(({ body }) => body)).toEqual([]);
    // In the order they were written in, or a sign says that they may not be.
    const numbers = theirs.flatMap(({ body }) =>
      body === '' || again.has(body) ? [] : [Number(/ (\d+) of /.exec(body)?.[1])],
    );
    const inOrder = [...numbers].sort((one, two) => one - two);
    if (!orderDiffers) expect(numbers).toEqual(inOrder);
  };

  // The lists that are true, and one that is not for each of them.
  let version = 5_000;
  const falseLists = new Map<Uuid, string[]>();
  for (const [at, { account }] of both.entries()) {
    const input = { account, deviceClass: 'web', keep: 'session' } as const;
    const stranger = await kit().cores(900 + at)({ ...input, records: [], log: null });
    await stranger.begin(office.now);
    const { entry } = await stranger.lists.first(office.now);
    // One with a device of its own, and two that name devices these people have, under other keys.
    const named = both.map(({ id }) => kit().forged(entry, account, id));
    falseLists.set(
      account,
      [entry, ...named].map((bytes) => Buffer.from(bytes).toString('base64url')),
    );
  }
  const truth = new Map(both.map(({ account }) => [account, office.people.get(account)?.entries]));
  const name = (account: Uuid, entries: readonly string[]): void => {
    version += 1;
    office.people.set(account, { entries: [...entries], version });
    for (const { people } of office.chats.values()) {
      if (people.has(account)) people.set(account, version);
    }
  };
  const honest = (): void => {
    // Two people have one chat, and the server cannot keep two: the later one stays.
    const shared = [...office.chats.values()]
      .filter(({ people }) => both.every(({ account }) => people.has(account)))
      .sort((one, two) => two.since - one.since);
    for (const { chat } of shared.slice(1)) office.chats.delete(chat);
    Object.assign(lies, HONEST);
    for (const [account, entries] of truth) {
      if (office.people.get(account)?.entries.join() !== entries?.join()) {
        name(account, entries ?? []);
      }
    }
  };

  const LIES: Record<string, () => void> = {
    'changes envelopes': () => (lies.envelopes = random.of(Object.keys(ENVELOPES))),
    'changes envelopes again': () => (lies.envelopes = random.of(Object.keys(ENVELOPES))),
    'changes the list of chats': () => (lies.queues = random.of(Object.keys(QUEUES))),
    'tells another place': () => (lies.place = random(7) - 3),
    'has faults': () => (lies.faults = random.of([5, 20, 60, 100])),
    'lies to one of them': () => (lies.to = random.of([null, ann.account, ben.account])),
    'loses a chat': () => {
      const [entry] = [...office.chats].filter(([, { kind }]) => kind === 'dm').slice(random(2));
      if (entry === undefined) return;
      office.chats.delete(entry[0]);
      if (random(2) === 0) forgotten.push(entry);
    },
    'has a lost chat again': () => {
      const again = forgotten.pop();
      if (again !== undefined && !office.chats.has(again[0])) office.chats.set(...again);
    },
    'names a device of its own': () => {
      const { account } = random.of(both);
      name(account, [random.of(falseLists.get(account) ?? [''])]);
    },
    'names an own device under another key': () => {
      // Its own id under another key, for both of them alike.
      const at = random(2);
      const { account } = random.of(both);
      const of = both[at] ?? ann;
      name(account, [falseLists.get(of.account)?.[1 + at] ?? '']);
    },
    'gives the list of the other one': () => {
      // The list of the one under the name of the other.
      const { account } = random.of(both);
      const [theirs] = both.filter((who) => who.account !== account);
      name(account, truth.get(theirs?.account ?? account) ?? []);
    },
    'gives other keys': () => (lies.packages = random.of(Object.keys(PACKAGES))),
    'gives another invitation': () => (lies.invitation = true),
    'is honest': honest,
  };
  /** Time goes by while it is done: some of it waits for an answer that never comes. */
  const meanwhile = async (work: Promise<unknown>): Promise<void> => {
    const now = { isDone: false };
    const done = work.finally(() => (now.isDone = true));
    for (;;) {
      await world.settled();
      if (now.isDone) break;
      await world.pass(5);
    }
    await done;
  };
  const openAgain = (who: Device): Promise<void> => {
    who.diesAt = Infinity;
    return meanwhile(who.restart());
  };
  const full = new Set<Device>();
  for (const who of both) {
    const { disk } = who;
    who.disk = {
      ...disk,
      write: (changes) =>
        full.has(who) ? Promise.reject(new StoreError('full')) : disk.write(changes),
    };
  }
  const BAD: Record<string, () => void> = {
    'has faults': () => (lies.faults = random.of([5, 20, 60, 100])),
    'has none': () => (lies.faults = 0),
    'has a full disk, or none': () => {
      if (random(2) === 0) full.clear();
      else full.add(random.of(both));
    },
    // The page ends anywhere in what it does next.
    'ends a page': () => {
      const who = random.of(both);
      who.diesAt = who.moments + 1 + random(40);
    },
    'loses the chat': () => {
      const [entry] = [...office.chats].filter(([, { kind }]) => kind === 'dm');
      if (entry === undefined || !isKnown()) return;
      office.chats.delete(entry[0]);
      forgotten.push(entry);
    },
    'has the lost chat again': () => {
      const again = forgotten.pop();
      if (again === undefined || office.chats.has(again[0])) return;
      for (const [chat, { kind, people }] of office.chats) {
        const isTheirs = both.every(({ account }) => people.has(account));
        if (kind === 'dm' && isTheirs) office.chats.delete(chat);
      }
      office.chats.set(...again);
    },
  };
  /** A server loses what it has, and nobody loses more than that: both had read all of it. */
  const isKnown = (): boolean =>
    both.every((who) => [...who.engine.kept.chats.values()].some((one) => one.isAccepted));
  const DOES: Record<string, () => Promise<unknown>> = {
    'one writes': () => write(random.of(both)),
    'one writes again': () => write(random.of(both)),
    'one looks': () => random.of(both).engine.look(),
    'both write at once': () => Promise.all(both.map((who) => write(who))),
    'both read and accept': async () => {
      for (const who of both) {
        await who.engine.sync();
        await world.settled();
        await accept(who);
      }
    },
    'one opens the page again': () => openAgain(random.of(both)),
    'a stranger writes': async () => {
      const eve = await world.device(`eve${String(strangers.length)}`);
      strangers.push(eve);
      await eve.write(await eve.engine.begin(random.of(both).account), 'buy this');
    },
    'the server says what is new, or not': () =>
      Promise.resolve((office.hasFrames = random(2) === 0)),
  };

  // Half of them know each other before.
  if (random(2) === 0) {
    await write(ann);
    await ben.engine.sync();
    await accept(ben);
    await write(ben);
    await world.pass(MINUTE);
  }
  const steps = 6 + random(12);
  for (let step = 0; step < steps; step += 1) {
    const lie = random(2) === 0 ? random.of(Object.keys(isTrue ? BAD : LIES)) : null;
    if (lie !== null) (isTrue ? BAD : LIES)[lie]?.();
    if (isTrue) {
      for (const who of both) if (who.isOver) await openAgain(who);
    }
    const deed = random.of(Object.keys(DOES));
    story.push(
      `${String(step)}: ${lie === null ? '' : `the server ${lie}, `}${deed} ${JSON.stringify(lies)}`,
    );
    const done = DOES[deed]?.() ?? Promise.resolve();
    if (isTrue) {
      // It may wait for an answer that never comes, or end with its page.
      void done.catch(() => undefined);
      await world.settled();
    } else await done;
    if (random(3) === 0) {
      const what = random.of(Object.keys(DEEDS));
      const who = random.of(both);
      story.push(`   ${who === ann ? 'Ann' : 'Ben'} ${what}`);
      const deedDone = DEEDS[what]?.(who) ?? Promise.resolve();
      if (isTrue) {
        void deedDone.catch(() => undefined);
        await world.settled();
      } else await deedDone;
    }
    // A text of yesterday goes only when its author says so: in a run without a lie none gets that old.
    await world.pass(random.of([1, 5, MINUTE, 600, 3_600, isTrue ? 10 : DAY]));
    for (const who of both) {
      who.diesAt = Infinity;
      if (who.isOver) await openAgain(who);
    }
    for (const who of both.filter((one) => !full.has(one))) {
      // No line that warns is taken away by anything a server does.
      const now = await warned(who);
      // But by the word of an author: whoever takes a text back explains where it is missing.
      expect(now + takenBack.size).toBeGreaterThanOrEqual(warnings.get(who) ?? 0);
      warnings.set(who, now);
      await holdsRequests(who);
      await holdsWords(who);
    }
  }

  // Honest from here on. Whoever opens the application sees what is there within a day.
  honest();
  full.clear();
  for (const who of both) who.diesAt = Infinity;
  await world.pass(5 * MINUTE);
  for (const who of both) {
    if (who.isOver) await openAgain(who);
  }
  office.hasFrames = true;
  for (let hour = 0; hour < 8; hour += 1) {
    for (const who of both) {
      await who.engine.look();
      await world.settled();
      await accept(who);
    }
    await world.pass(3 * 3_600);
  }
  const last = [await write(ann, 'last'), await write(ben, 'last')];
  for (let hour = 0; hour < 8; hour += 1) {
    for (const who of both) {
      await who.engine.look();
      await world.settled();
      await accept(who);
    }
    await world.pass(3 * 3_600);
  }
  // Whoever reads that a text may not have been read sends it again.
  let hasPressed = false;
  for (const who of isTrue ? [] : both) {
    const chat = await chatOf(who);
    const thread = await chatsOf(who.engine).thread({ chat, before: null, limit: 500 });
    for (const line of thread?.lines ?? []) {
      const body = line.type === 'text' && line.content?.t === 'text' ? line.content.body : null;
      if (line.type !== 'text' || !line.mayBeUnread || !last.includes(body ?? '')) continue;
      again.add(body ?? '');
      await chatsOf(who.engine).sendAgain({ message: line.message });
      hasPressed = true;
    }
  }
  if (hasPressed) pressed += 1;
  for (let hour = 0; hour < 4; hour += 1) {
    for (const who of both) {
      await who.engine.look();
      await world.settled();
    }
    await world.pass(3 * 3_600);
  }
  for (const who of both) {
    await holdsRequests(who);
    await holdsWords(who);
  }
  office.asked();
  await world.pass(DAY);
  const asked = office.asked(ann.account).length;

  expect(world.unforeseen).toEqual([]);
  // It does not go on asking for what is over.
  expect(asked).toBeLessThan(200);
  for (const who of both) {
    const from = other(who);
    expect(who.engine.state).toBe('ready');
    const list = await chatsOf(who.engine).list(null);
    expect(list.filter((one) => one.other === from.account)).toHaveLength(1);
    const lines = await who.lines(await chatOf(who));
    const words = lines.flatMap((line) =>
      line.type === 'text' && line.sentAgainAs === undefined && line.content?.t === 'text'
        ? [{ isOwn: line.from.account === who.account, body: line.content.body ?? '' }]
        : [],
    );
    const theirs = words.filter(({ isOwn }) => !isOwn).map(({ body }) => body);
    // Both write to each other again.
    expect(theirs).toContain(last[from === ann ? 0 : 1]);
    // Nothing twice, and nothing under a false name.
    const once = theirs.filter((body) => !again.has(body));
    expect(new Set(once).size).toBe(once.length);
    const known = (body: string): boolean =>
      written.get(from)?.includes(body) === true || maybe.has(body);
    expect(theirs.filter((body) => !known(body))).toEqual([]);
    if (isTrue) {
      const isDue = (body: string): boolean =>
        !takenBack.has(body) && excused.get(who)?.has(body) !== true;
      expect(
        (written.get(from) ?? []).filter((body) => isDue(body) && !theirs.includes(body)),
      ).toEqual([]);
      expect(theirs.filter((body) => takenBack.has(body))).toEqual([]);
    }
    // "Sent" says that the other one can open it. Else a line of theirs, or the text itself, says so.
    const thread = await chatsOf(from.engine).thread({
      chat: await chatOf(from),
      before: null,
      limit: 500,
    });
    const sent = (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.isOwn && line.state === 'sent' && !line.mayBeUnread
        ? [{ body: line.content?.t === 'text' ? (line.content.body ?? '') : '', place: line.place }]
        : [],
    );
    const said = sent.map(({ body }) => body);
    const silent = said.filter((body, at) => {
      if (theirs.includes(body) || excused.get(who)?.has(body) === true) return false;
      // Where the text itself stands, or between the same neighbours: one that went again has others.
      const place = sent[at]?.place;
      if (lines.some((line) => WARNS.includes(line.type) && line.place === place)) return false;
      const isThere = (one: string): boolean => theirs.includes(one);
      const before = said.slice(0, at).findLast(isThere);
      const after = said.slice(at).find(isThere);
      const orderOf = (one: string | undefined): number =>
        lines.findIndex(
          (line) => line.type === 'text' && line.content?.t === 'text' && line.content.body === one,
        );
      const start = before === undefined ? 0 : orderOf(before);
      const end = after === undefined ? lines.length : orderOf(after);
      return !lines.slice(start, end).some(({ type }) => WARNS.includes(type));
    });
    expect(silent).toEqual([]);
    // Every text is somewhere: nothing was dropped without a word.
    const own = (thread?.lines ?? []).filter((line) => line.type === 'text' && line.isOwn);
    expect(own.length).toBeGreaterThanOrEqual(written.get(from)?.length ?? 0);
  }
  // Whoever asks is on the screen, once the server says truly who it is.
  for (const who of both) {
    const list = await chatsOf(who.engine).list(null);
    const hidden = strangers.filter(({ account }) => {
      const isThere = [...office.chats.keys()].some(
        (chat) => trulyIn(chat, account) === who.account,
      );
      return isThere && !list.some((one) => one.other === account);
    });
    expect(hidden.map(({ account }) => account)).toEqual([]);
  }
  for (const eve of strangers) {
    for (const { chat } of eve.engine.kept.chats.values()) {
      const read = (await eve.lines(chat)).filter(isText);
      expect(read.filter((line) => line.from.account !== eve.account)).toEqual([]);
    }
  }
}

describe('a server that lies at random, and is honest again', () => {
  it.each(Array.from({ length: COUNT }, (_, at) => FROM + at))(
    'keeps every rule: seed %s',
    async (seed) => {
      const story: string[] = [];
      await run(seed, story).catch((error: unknown) => {
        console.info([`seed ${String(seed)}`, ...story].join('\n'));
        throw error;
      });
    },
    20_000,
  );
  it('says how often somebody had to press "Send again"', () => {
    console.info(`${String(pressed)} of ${String(COUNT)} runs needed "Send again"`);
  });
});
