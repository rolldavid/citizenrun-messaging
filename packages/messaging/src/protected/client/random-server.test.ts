import { describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { ACCEPT } from '../testing/office.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { Line } from './rows.ts';
import { AskedError } from './one-of-many.ts';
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
type Invitation = ProtectedRoutes['GET /chat-queues/{id}/invitation']['answer'];
type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Packages = ProtectedRoutes['POST /chat-packages']['answer'];
type Random = { (below: number): number; of: <T>(all: readonly T[]) => T };

const MINUTE = 60;
const DAY = 86_400;
// Sixty: in the first fifty two of the lies that have to happen do not.
const [FROM = 1, COUNT = 60] = (process.env['PROTECTED_SEEDS'] ?? '')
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
const ENVELOPES: Record<
  string,
  (random: Random, answer: Fetched, seen: Fetched['queues']) => Fetched
> = {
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
  // What another chat brought in this answer or in an earlier one.
  mixes_chats: (_random, answer, seen) => ({
    ...answer,
    queues: answer.queues.map((one) => ({
      ...one,
      envelopes: seen.findLast(({ chat }) => chat !== one.chat)?.envelopes ?? one.envelopes,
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

/** Those that say that something did not come. "Restarted" stands after every chat that was lost. */
const LACKS = ['missing', 'unreadable'];

const HONEST = {
  envelopes: null,
  queues: null,
  packages: null,
  invitation: false,
  place: 0,
  faults: 0,
  mute: null,
  renames: false,
  to: null,
};
/** What this device asks for. Any of it may have no answer for a while, and has one later. */
const ROUTES = [
  ACCEPT,
  'GET /chat-queues',
  'GET /chat-queues/{id}/invitation',
  'GET /chat-queues/{id}/people',
  'POST /chat-identities',
  'POST /chat-packages',
  'POST /chat-queues/envelopes',
  'POST /chat-queues/{id}/changes',
  'POST /chat-queues/{id}/periods',
  'POST /chat-queues/{id}/texts',
  'POST /protected-chats',
];
/** Refusals that say nothing of the request itself. */
const TROUBLES = [
  [429, 'rate_limited'],
  [500, 'internal'],
  [503, 'protected_paused'],
] as const;

/**
 * How often each thing really came to pass, past every condition that stands before it. One that never does
 * tests nothing, however many runs there are.
 */
const happened = new Map<string, number>();
const did = (what: string): void => void happened.set(what, (happened.get(what) ?? 0) + 1);

/** What has to come to pass in the runs of the suite, and in every larger round. */
const OFTEN = [
  'a list is changed',
  'another invitation',
  'another place',
  'a stranger under another name',
  'envelopes has_nothing',
  'envelopes mixes_chats',
  'honest: a conversation is deleted',
  'honest: a disk is full',
  'honest: a page is opened again',
  'honest: a request is answered',
  'honest: a request lost',
  'honest: a request refused',
  'honest: a request silent',
  'honest: a request unanswered',
  'honest: a text is taken back',
  'honest: taken back while both write',
  'honest: taken back while both write, the chat lost',
  'honest: the chat of the two is lost',
  'lying: a chat is lost',
  'lying: a conversation is deleted',
  'lying: a page is opened again',
  'lying: a request is answered',
  'lying: a request lost',
  'lying: a request refused',
  'lying: a request unanswered',
  'lying: a text is discarded',
  'lying: a text is taken back',
  'lying: taken back while both write',
  'lying: taken back while both write, the chat lost',
  'lying: the chat of the two is lost',
  'queues miscounts',
  'queues turns_requests',
];
/** What two hundred runs have for sure. */
const SELDOM = [
  'a stranger opens nothing',
  'envelopes empties',
  'envelopes leaves_out',
  'envelopes leaves_out_the_end',
  'envelopes repeats',
  'honest: a lost chat is there again',
  'honest: a chat is set back to an older part',
  'honest: a page ended and is opened again',
  'honest: a text is discarded',
  'honest: a text says that it may not have been read, and is sent again',
  'lying: a chat is set back to an older part',
  'lying: a lost chat is there again',
  'lying: a text is sent again',
  'no answer: GET /chat-queues',
  'no answer: GET /chat-queues/{id}/invitation',
  'no answer: GET /chat-queues/{id}/people',
  'no answer: POST /chat-identities',
  'no answer: POST /chat-packages',
  'no answer: POST /chat-queues/envelopes',
  'no answer: POST /chat-queues/{id}/texts',
  'no answer: POST /protected-chats',
  'no answer: the application: accept',
  'packages gives_others',
  'packages repeats',
  'queues brings_nobody_in',
  'queues forgets_some',
  'queues names_others',
];
/** What only a round of a thousand runs has for sure. */
const RARELY = [
  'envelopes gives_others',
  'honest: a request is answered unopened',
  'lying: a request is answered unopened',
  'no answer: POST /chat-queues/{id}/changes',
  'packages names_others',
];
/**
 * What about every third round of a thousand has. The client begins hardly any new period, and hardly ever
 * leaves a text standing that has to be sent again: `new-period` and `unread-texts` have tests of their own
 * for both.
 */
const HARDLY = ['honest: a text is sent again', 'no answer: POST /chat-queues/{id}/periods'];

/** How many runs ended with somebody who had to press "Send again", and how often in each kind of run. */
let pressed = 0;
const presses = { honest: 0, lying: 0 };
/** Of one run, the most there were. */
let mostPresses = 0;
let mostAt = 0;
/** More than that is a fault, whatever the server did: a person presses it for a few texts, and seldom. */
const PRESSES_A_RUN = 12;
const PRESSED_OF_100 = 8;
/** Runs from before this event came: they stay what they were. */
const SET_BACK = 'has less of the chat again';

async function run(seed: number, story: string[], isFromBefore: boolean): Promise<void> {
  const random = randomFrom(seed);
  const isTrue = seed % 3 === 0;
  const server = isTrue ? 'honest' : 'lying';
  const world = new World();
  const { office } = world;
  const lies: {
    envelopes: string | null;
    queues: string | null;
    packages: string | null;
    invitation: boolean;
    place: number;
    faults: number;
    /** The kind of request that has no answer: it never arrives, or it is done and nobody hears of it. */
    mute: { route: string; fault: 'lost' | 'unanswered' } | null;
    /** The chats of strangers under the name of the other one, and nothing that opens them. */
    renames: boolean;
    /** Whom it lies to; null: to both. */
    to: Uuid | null;
  } = { ...HONEST };
  const packages: Packages = { packages: [] };
  const invitations: unknown[] = [];
  const fetched: Fetched['queues'][number][] = [];
  /** Notes a lie only when it says something else than the truth. */
  const told = (lie: string, answer: unknown, said: unknown): unknown => {
    if (JSON.stringify(answer) !== JSON.stringify(said)) did(lie);
    return said;
  };
  lyingServer(world, (account, route, answer) => {
    if (route === 'POST /chat-packages') {
      const { packages: some } = answer as Packages;
      packages.packages = [...packages.packages, ...some].slice(-6);
    }
    if (route.endsWith('/invitation')) invitations.push(answer);
    if (route === 'POST /chat-queues/envelopes') {
      const { queues } = answer as Fetched;
      fetched.push(...queues.filter(({ envelopes }) => envelopes.length > 0));
    }
    if (lies.to !== null && account !== lies.to) return answer;
    if (route === 'POST /chat-packages' && lies.packages !== null && packages.packages.length > 0) {
      const said = PACKAGES[lies.packages]?.(random, answer, packages);
      return told(`packages ${lies.packages}`, answer, said ?? answer);
    }
    // The invitation of another chat, or of another person, at the place that was asked for.
    if (route.endsWith('/invitation') && lies.renames) {
      const [, chat] = /^GET \/chat-queues\/([^/]+)\//.exec(route) ?? [];
      if (isOfStranger(chat, account)) {
        return told('a stranger opens nothing', answer, {
          ...(answer as Invitation),
          welcome: (answer as Invitation).secrets,
        });
      }
    }
    if (route === 'GET /chat-queues' && lies.renames) {
      const { queues, ...rest } = answer as Queues;
      const named = queues.map((one) =>
        isOfStranger(one.chat, account)
          ? {
              ...one,
              person: account === ann.account ? ben.account : ann.account,
              isRequest: false,
            }
          : one,
      );
      return told('a stranger under another name', answer, { ...rest, queues: named });
    }
    if (route.endsWith('/invitation') && lies.invitation) {
      const said = {
        ...(random.of(invitations) as object),
        place: (answer as { place: number }).place,
      };
      return told('another invitation', answer, said);
    }
    if (route === 'POST /chat-queues/envelopes' && lies.envelopes !== null) {
      const said = ENVELOPES[lies.envelopes]?.(random, answer, fetched);
      return told(`envelopes ${lies.envelopes}`, answer, said ?? answer);
    }
    if (route === 'GET /chat-queues' && lies.queues !== null) {
      const said = QUEUES[lies.queues]?.(random, answer);
      return told(`queues ${lies.queues}`, answer, said ?? answer);
    }
    if (route.endsWith('/texts') && lies.place !== 0) {
      const { place } = answer as { place: number };
      return told('another place', answer, { place: Math.max(1, place + lies.place) });
    }
    return answer;
  });
  office.fault = (route) => {
    if (lies.mute?.route === route) {
      did(`no answer: ${route}`);
      return lies.mute.fault;
    }
    if (lies.faults === 0 || random(100) >= lies.faults) return null;
    const kind = random(3);
    if (kind < 2) {
      const fault = kind === 0 ? 'lost' : isTrue && random(4) === 0 ? 'silent' : 'unanswered';
      did(`${server}: a request ${fault}`);
      return fault;
    }
    did(`${server}: a request refused`);
    const [status, code] = random.of(isTrue ? TROUBLES : REFUSALS);
    return new ServerRefusal(status, code, status === 429 ? 1 + random(30) : null);
  };

  // Requests of the two pass each other on the way, there and back.
  office.onItsWay = async () => {
    for (let turns = random(3) === 0 ? random(400) : 0; turns > 0; turns -= 1)
      await Promise.resolve();
  };

  const forgotten: Parameters<typeof office.chats.set>[] = [];
  /** The server really lost the chat of the two in this run, or has less of it. */
  let hasLost = false;
  /** What the chat of the two was like after each step. */
  const parts: Parameters<typeof office.chats.set>[] = [];
  const chatOfBoth = (): Parameters<typeof office.chats.set> | undefined =>
    [...office.chats].find(
      ([, { kind, people }]) => kind === 'dm' && both.every(({ account }) => people.has(account)),
    );
  /** As after a backup was put back. One of an earlier period is another matter, and has tests of its own. */
  const setBack = (): void => {
    const [id, chat] = chatOfBoth() ?? [];
    if (id === undefined || chat === undefined || !isKnown()) return;
    const older = parts.filter(
      ([one, part]) =>
        one === id && part.period === chat.period && part.envelopes.length < chat.envelopes.length,
    );
    if (older.length === 0) return;
    did(`${server}: a chat is set back to an older part`);
    hasLost = true;
    office.chats.set(id, structuredClone(random.of(older)[1]));
  };
  // Whom each of them has said yes to: by "Accept", or by a first text to somebody who does not ask on the
  // screen. This run keeps it by itself, and holds the client to it.
  const yes = new Set<string>();
  const yesOf = (account: Uuid, person: Uuid): string => `${account} to ${person}`;
  /**
   * Who wrote to somebody who was asking them. The text waits as long as they ask. When their request is
   * gone, because the server has lost it, it is a first text like any other, and that is a yes.
   */
  const wroteBack = new Map<string, Set<Uuid>>();
  const isYes = (who: Device, person: Uuid): boolean => {
    const said = yesOf(who.account, person);
    const asked = wroteBack.get(said);
    const isThere = [...(asked ?? [])].some((chat) => {
      const row = who.engine.kept.chats.get(chat);
      return row !== undefined && !row.isOver;
    });
    if (asked !== undefined && !isThere) yes.add(said);
    return yes.has(said);
  };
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
  /**
   * Whose devices have the keys of a period beside this one's. A server that calls a stranger by the name of
   * a friend gets a period with the friend in the stranger's chat: then the invitation says who is there.
   */
  const trulyWith = (chat: Uuid, period: number, account: Uuid): Uuid[] => {
    const [, there] = [...office.chats, ...forgotten].find(([id]) => id === chat) ?? [];
    const inside = there?.kind === 'dm' && there.period === period ? there.members : [];
    const others = inside.filter((one) => one.account !== account).map((one) => one.account);
    if (others.length > 0) return [...new Set(others)];
    const person = trulyIn(chat, account);
    return person === undefined ? [] : [person];
  };
  const isOfStranger = (chat: Uuid | undefined, account: Uuid): boolean => {
    const person = trulyIn(chat, account);
    return person !== undefined && strangers.some((eve) => eve.account === person);
  };
  /**
   * A yes to somebody this person did say yes to, in a chat the server gives to another one: by who has the
   * keys of its period, and before there is any by whom the server has named.
   */
  const isSaidToFriend = (chat: Uuid | undefined, account: Uuid): boolean => {
    const rows = world.devices
      .filter((one) => one.account === account && !one.isOver)
      .flatMap((one) => one.lastEngine?.kept.chats.get(chat ?? '') ?? []);
    return rows.some((row) => {
      const named = row.people.filter((one) => one !== account);
      const others = row.status === null ? named : trulyWith(row.chat, row.status.period, account);
      return others.length > 0 && others.every((one) => yes.has(yesOf(account, one)));
    });
  };
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    const { account } = session;
    const isTold = (what: string, chat: Uuid | undefined): void => {
      const person = trulyIn(chat, account);
      if (what === 'accept' && unopened.has(`${account} in ${String(chat)}`)) return;
      if (what === 'accept' && isSaidToFriend(chat, account)) return;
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
      if (person === null || last === null || isYes(who, person)) continue;
      // What this person wrote to somebody who asks as well may stand by itself: nothing of the other one is
      // in it.
      const thread = await chatsOf(who.engine).thread({
        chat: who.shown(chat),
        before: null,
        limit: 500,
      });
      if (thread?.lines.every((line) => line.type === 'text' && line.isOwn) === true) continue;
      expect([person, isRequest]).toEqual([person, true]);
      // They look at it. That is told to nobody.
      await who.engine.markRead(chat, { chat: chat, order: 10_000 });
      await world.settled();
    }
    expect(unasked).toEqual([]);
    // No device ever takes a person for accepted whom its owner did not accept under that person's own name.
    const taken = [...who.engine.kept.chats.values()].flatMap((row) => {
      if (row.status === null) return [];
      const isTaken = row.isAccepted || !row.waitsForYes || row.status.state === 'active';
      return isTaken
        ? trulyWith(row.chat, row.status.period, who.account)
            .filter((person) => !isYes(who, person))
            .map((person) => yesOf(who.account, person))
        : [];
    });
    expect(taken).toEqual([]);
  };
  /** Whoever writes to somebody who does not ask on the screen says yes. */
  const writesTo = async (who: Device): Promise<void> => {
    const { account } = other(who);
    const list = who.isOver ? [] : await chatsOf(who.engine).list(null);
    // A request of somebody else under this name is not theirs, and the text does not go there.
    const isTheirs = (chat: Uuid): boolean =>
      [undefined, account].includes(trulyIn(chat, who.account));
    const asking = list
      .filter((one) => one.other === account && one.isRequest && isTheirs(one.chat))
      .map((one) => one.chat);
    const said = yesOf(who.account, account);
    if (asking.length === 0) yes.add(said);
    else wroteBack.set(said, new Set([...(wroteBack.get(said) ?? []), ...asking]));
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
        did(
          `${server}: a request is answered${chats.get(chat)?.status == null ? ' unopened' : ''}`,
        );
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

  /**
   * Everything that stands in a chat. It may turn out to be with somebody else while it is read: the screen
   * is told so, and asks again by the name it has then.
   */
  const threadOf = async (who: Device, chat: Uuid) => {
    const ask = () =>
      chatsOf(who.engine).thread({ chat: who.shown(chat), before: null, limit: 500 });
    try {
      return await ask();
    } catch (error) {
      if (error instanceof AskedError && error.code === 'wrong_person') return ask();
      throw error;
    }
  };

  // What people take back, send again, delete and discard, and what must hold of it on every step.
  type Shown = { body: string; message: Uuid; isOwn: boolean; state: string; mayBeUnread: boolean };
  const shown = async (
    who: Device,
    of?: Uuid,
  ): Promise<{
    texts: Shown[];
    orderDiffers: boolean;
    restartedAt: number | null;
    /** A line says that something is missing here, or that the chat began anew. */
    isWarned: boolean;
  }> => {
    const thread = await threadOf(who, of ?? (await chatOf(who)));
    let restartedAt: number | null = null;
    const texts = (thread?.lines ?? []).flatMap((line, at, all) => {
      if (line.type === 'restarted')
        restartedAt = all.slice(0, at).filter(({ type }) => type === 'text').length;
      if (line.type !== 'text') return [];
      const { message, isOwn, state, mayBeUnread, content } = line;
      const body = content?.t === 'text' ? (content.body ?? '') : '';
      return [{ body, message, isOwn, state, mayBeUnread }];
    });
    const signs = ['missing', 'restarted'];
    const isWarned = (thread?.lines ?? []).some(({ type }) => signs.includes(type));
    return { texts, orderDiffers: thread?.chat.orderDiffers === true, restartedAt, isWarned };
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
  /** "Discard" was pressed, and there was no answer yet. */
  const pressedDiscard = new Map<Uuid, { who: Device; body: string }>();
  const isDiscarded = (who: Device, body: string): void => {
    written.set(
      who,
      (written.get(who) ?? []).filter((one) => one !== body),
    );
    maybe.add(body);
  };
  const DEEDS: Record<string, (who: Device) => Promise<void>> = {
    'takes a text back': async (who) => {
      const one = await some(who, ({ isOwn, state }) => isOwn && state === 'sent');
      if (one === null) return;
      // Without an answer nobody knows yet whether it was taken.
      did(`${server}: a text is taken back`);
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
      did(`${server}: a text is sent again`);
      again.add(one.body);
      await who.engine.sendAgain(one.message);
    },
    'discards a text': async (who) => {
      const isWaiting = ['ask_again', 'refused', 'waiting', 'not_sent', 'sending'];
      const one = await some(who, ({ isOwn, state }) => isOwn && isWaiting.includes(state));
      if (one === null) return;
      // The page may end before it says whether the text is gone. Then its own screen says so.
      pressedDiscard.set(one.message, { who, body: one.body });
      const isGone = await who.engine.discard(one.message);
      pressedDiscard.delete(one.message);
      if (!isGone) return;
      did(`${server}: a text is discarded`);
      isDiscarded(who, one.body);
    },
    'deletes the conversation': async (who) => {
      const person = other(who);
      const list = who.isOver ? [] : await chatsOf(who.engine).list(null);
      const theirs = list.filter((one) => one.other === person.account);
      // Never a request: to delete one is to decline it, and what follows goes by other rules.
      const [there] = theirs;
      if (there === undefined || theirs.some(({ isRequest }) => isRequest)) return;
      did(`${server}: a conversation is deleted`);
      const before = await shown(who, there.chat);
      // What the other one wrote so far may be deleted with it, and what was not sent yet goes as well.
      for (const body of bodiesOf(person)) excused.get(who)?.add(body);
      for (const body of bodiesOf(who)) excused.get(person)?.add(body);
      written.set(who, []);
      for (const body of bodiesOf(who)) maybe.add(body);
      // The page may end before it says that it is done.
      warnings.set(who, 0);
      await who.engine.deleteChat(there.chat);
      for (const { body } of before.texts) if (body !== '') deleted.get(who)?.add(body);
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
    const { texts, orderDiffers, restartedAt, isWarned } = await shown(who);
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
    // An honest server that lost the chat and has it again gives an older text after a newer one that came
    // in between: "restarted" stands between the two, and below it the order holds (`lost-chat.test.ts`).
    // Without such a loss there is no such line.
    if (isTrue && !hasLost) expect(restartedAt).toBeNull();
    const isJudged = new Set(isTrue && hasLost ? texts.slice(restartedAt ?? 0) : texts);
    const numbers = theirs.flatMap((one) =>
      one.body === '' || again.has(one.body) || !isJudged.has(one)
        ? []
        : [Number(/ (\d+) of /.exec(one.body)?.[1])],
    );
    const inOrder = [...numbers].sort((one, two) => one - two);
    // Of a server that lies it is enough that this person sees that something is missing or began anew.
    const isExcused = orderDiffers || (!isTrue && isWarned);
    if (!isExcused) expect(numbers).toEqual(inOrder);
  };

  /** No line stands under a person who did not write it, and nothing in a chat with somebody else. */
  const holdsAuthors = async (who: Device): Promise<void> => {
    const writes = (account: Uuid, body: string): boolean => {
      if (account === ann.account) return body.endsWith(' of Ann');
      if (account === ben.account) return body.endsWith(' of Ben');
      return body === 'buy this';
    };
    for (const { chat, other: person } of await chatsOf(who.engine).list(null)) {
      const thread = await threadOf(who, chat);
      // It has another name since the list was asked for.
      if (thread !== null && thread.chat.other !== person) continue;
      const wrong = (thread?.lines ?? []).flatMap((line) => {
        if (line.type !== 'text' || line.content?.t !== 'text') return [];
        const body = line.content.body ?? '';
        const author = line.isOwn ? who.account : person;
        // What this one wrote to the other one stands in no chat with a stranger.
        const isMisplaced = line.isOwn && person !== null && person !== other(who).account;
        return author === null || !writes(author, body) || isMisplaced ? [body] : [];
      });
      expect([person, wrong]).toEqual([person, []]);
    }
    // An id is a chat, or it leads to one.
    const { chats, moved } = who.engine.kept;
    expect([...moved.keys()].filter((id) => chats.has(id))).toEqual([]);
  };
  /** What the two write to each other nobody else reads. */
  const holdsReaders = async (): Promise<void> => {
    for (const one of world.devices) {
      if (one.account === ann.account || one.account === ben.account || one.isOver) continue;
      for (const { chat } of one.engine.kept.chats.values()) {
        const read = await one.reads(chat);
        expect(read.filter((line) => / of (Ann|Ben)$/u.test(line))).toEqual([]);
      }
    }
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
    if (office.people.get(account)?.entries.join() !== entries.join()) did('a list is changed');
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
    'calls strangers by another name': () => (lies.renames = true),
    'calls them by their own': () => (lies.renames = false),
    'gives no answer to one kind of request': () =>
      (lies.mute = { route: random.of(ROUTES), fault: random.of(['lost', 'unanswered']) }),
    'answers all of them again': () => (lies.mute = null),
    'lies to one of them': () => (lies.to = random.of([null, ann.account, ben.account])),
    'loses a chat': () => {
      const [entry] = [...office.chats].filter(([, { kind }]) => kind === 'dm').slice(random(2));
      if (entry === undefined) return;
      did('lying: a chat is lost');
      office.chats.delete(entry[0]);
      if (random(2) === 0) forgotten.push(entry);
    },
    'has a lost chat again': () => {
      const again = forgotten.pop();
      if (again === undefined || office.chats.has(again[0])) return;
      did('lying: a lost chat is there again');
      office.chats.set(...again);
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
    [SET_BACK]: () => {
      setBack();
    },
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
    did(`${server}: a page ${who.isOver ? 'ended and ' : ''}is opened again`);
    who.diesAt = Infinity;
    return meanwhile(who.restart());
  };
  const full = new Set<Device>();
  const isFull = (): Promise<never> => {
    did('honest: a disk is full');
    return Promise.reject(new StoreError('full'));
  };
  for (const who of both) {
    const { disk } = who;
    who.disk = {
      ...disk,
      write: (changes) => (full.has(who) ? isFull() : disk.write(changes)),
    };
  }
  const BAD: Record<string, () => void> = {
    'has faults': () => (lies.faults = random.of([5, 20, 60, 100])),
    'has none': () => {
      lies.faults = 0;
      lies.mute = null;
    },
    'gives no answer to one kind of request': () =>
      (lies.mute = { route: random.of(ROUTES), fault: random.of(['lost', 'unanswered']) }),
    'answers all of them again': () => (lies.mute = null),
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
      did(`${server}: the chat of the two is lost`);
      hasLost ||= entry[0] === chatOfBoth()?.[0];
      office.chats.delete(entry[0]);
      forgotten.push(entry);
    },
    'has the lost chat again': () => {
      const again = forgotten.pop();
      if (again === undefined || office.chats.has(again[0])) return;
      did('honest: a lost chat is there again');
      for (const [chat, { kind, people }] of office.chats) {
        const isTheirs = both.every(({ account }) => people.has(account));
        if (kind !== 'dm' || !isTheirs) continue;
        hasLost = true;
        office.chats.delete(chat);
      }
      office.chats.set(...again);
    },
    [SET_BACK]: () => {
      setBack();
    },
  };
  /**
   * A server loses what it has, and nobody loses more than that: the two write to each other. Whoever asked
   * first has no yes of their own in the row, but a text of the other one.
   */
  const isKnown = (): boolean =>
    both.every((who) =>
      [...who.engine.kept.chats.values()].some(
        ({ kind, people, waitsForYes, isAccepted, newestOther }) =>
          kind === 'dm' &&
          people.includes(other(who).account) &&
          !waitsForYes &&
          (isAccepted || newestOther !== null),
      ),
    );
  const DOES: Record<string, () => Promise<unknown>> = {
    'one writes': () => write(random.of(both)),
    'one writes again': () => write(random.of(both)),
    'one looks': () => random.of(both).engine.look(),
    'both write at once': () => Promise.all(both.map((who) => write(who))),
    // The word that takes it back passes what the two write. The other one has read the text, and the
    // server has lost the chat under them.
    'both write while one takes a text back': async () => {
      const who = random.of(both);
      if (both.some((one) => one.isOver)) return;
      office.hasFrames = true;
      const body = await write(who);
      await other(who).engine.look();
      await world.settled();
      if (random(3) > 0) BAD['loses the chat']?.();
      const chat = await chatOf(who);
      const one = (await shown(who)).texts.find((text) => text.body === body);
      const work: Promise<unknown>[] = [];
      if (one?.state === 'sent') {
        const back = who.engine.remove(chat, one.message);
        work.push(back.then(() => takenBack.add(body)));
      }
      if (work.length > 0) {
        did(
          `${server}: taken back while both write${office.chats.has(chat) ? '' : ', the chat lost'}`,
        );
      }
      await Promise.all([...work, ...both.map((each) => write(each))]);
    },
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
  /** Whatever the server does, nobody asks it without end: some for what is done, and some for each hour. */
  let countedAt = office.now;
  const holdsBack = (): void => {
    const asked = office.asked().length;
    const hours = (office.now - countedAt) / 3_600;
    countedAt = office.now;
    // Every five minutes at most for a text that waits, in each chat and on each device: the list of the
    // chats, and one try for each of them.
    const devices = world.devices.filter((one) => !one.isOver).length;
    expect(asked).toBeLessThan(300 + Math.max(150, 30 * devices) * hours);
  };
  const events = Object.keys(isTrue ? BAD : LIES).filter(
    (event) => !isFromBefore || event !== SET_BACK,
  );
  const steps = 6 + random(12);
  for (let step = 0; step < steps; step += 1) {
    const part = chatOfBoth();
    if (part !== undefined) parts.push(structuredClone(part));
    const lie = random(2) === 0 ? random.of(events) : null;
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
      await holdsAuthors(who);
    }
    await holdsReaders();
    holdsBack();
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
  // Whoever reads that a text may not have been read sends it again. Without a lie each of them arrives then.
  let pressedHere = 0;
  for (const who of both) {
    const chat = await chatOf(who);
    const thread = await chatsOf(who.engine).thread({
      chat: who.shown(chat),
      before: null,
      limit: 500,
    });
    for (const line of thread?.lines ?? []) {
      const body = line.type === 'text' && line.content?.t === 'text' ? line.content.body : null;
      if (line.type !== 'text' || body == null) continue;
      // What a server that lied has left behind can still cost a text: it says so, and goes when asked.
      const isRefused = !isTrue && line.isOwn && line.state === 'refused';
      // A request takes three texts. Whoever wrote more was told so, and sends them after the answer.
      const isTooMany = isTrue && line.isOwn && line.refusal === 'awaiting_reply';
      // So is the word that takes one of the three back.
      if (isTrue && line.isOwn && line.removal === 'refused') {
        did(`${server}: a text of a request is taken back after the answer`);
        await chatsOf(who.engine).remove({ chat: who.shown(chat), message: line.message });
        continue;
      }
      if (!line.mayBeUnread && !isRefused && !isTooMany) continue;
      if (!isTrue && !last.includes(body)) continue;
      if (isTooMany) {
        did(`${server}: a text too many of a request is sent after the answer`);
        again.add(body);
        await chatsOf(who.engine).sendAgain({ message: line.message });
        continue;
      }
      if (isRefused) did(`${server}: the last text says that it was not sent, and is sent again`);
      else did(`${server}: a text says that it may not have been read, and is sent again`);
      again.add(body);
      await chatsOf(who.engine).sendAgain({ message: line.message });
      pressedHere += 1;
      presses[isTrue ? 'honest' : 'lying'] += 1;
    }
  }
  if (pressedHere > 0) pressed += 1;
  if (pressedHere > mostPresses) [mostPresses, mostAt] = [pressedHere, seed];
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
    await holdsAuthors(who);
  }
  await holdsReaders();
  // However long they could not get in: what was in vain is not written there again and again.
  for (const { kind, envelopes } of office.chats.values()) {
    if (kind === 'dm') expect(envelopes.length).toBeLessThan(100);
  }
  office.asked();
  await world.pass(DAY);
  const asked = office.asked(ann.account).length;

  expect(world.unforeseen).toEqual([]);
  // It does not go on asking for what is over.
  expect(asked).toBeLessThan(200);
  for (const [message, { who, body }] of pressedDiscard) {
    if (!(await shown(who)).texts.some((text) => text.message === message)) isDiscarded(who, body);
  }
  /** What waited for more than a day, and asks its author whether it is still to go. */
  const asksAgain = new Map<Device, Set<string>>();
  /** What says "removed" on the screen of its author. */
  const removedOf = new Map<Device, Set<string>>();
  for (const who of both) {
    const own = (await shown(who)).texts.filter(({ isOwn }) => isOwn);
    const gone = own.filter(({ state }) => state === 'removed');
    const asks = own.filter(({ state }) => state === 'ask_again');
    asksAgain.set(who, new Set(asks.map(({ body }) => body)));
    removedOf.set(who, new Set(gone.map(({ message }) => message)));
  }
  const removedAt = (who: Device): Set<string> => removedOf.get(who) ?? new Set();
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
      // Its page may have ended when it was taken back. Then its own screen says so.
      const isRemovedThere = (body: string): boolean =>
        (idsOf.get(body) ?? []).some((id) => removedAt(from).has(id));
      const isDue = (body: string): boolean =>
        !takenBack.has(body) &&
        excused.get(who)?.has(body) !== true &&
        !isRemovedThere(body) &&
        asksAgain.get(from)?.has(body) !== true;
      expect(
        (written.get(from) ?? []).filter((body) => isDue(body) && !theirs.includes(body)),
      ).toEqual([]);
      expect(theirs.filter((body) => takenBack.has(body))).toEqual([]);
    }
    // "Sent" says that the other one can open it. Else a line of theirs, or the text itself, says so.
    const thread = await chatsOf(from.engine).thread({
      chat: from.shown(await chatOf(from)),
      before: null,
      limit: 500,
    });
    const sent = (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.isOwn && line.state === 'sent' && !line.mayBeUnread
        ? [{ body: line.content?.t === 'text' ? (line.content.body ?? '') : '', place: line.place }]
        : [],
    );
    // What says "removed" on its author's screen is on no other one.
    const isRemoved = (body: string): boolean =>
      (idsOf.get(body) ?? []).some((id) => removedAt(from).has(id));
    // Only a server that lied can keep the word of it back, and then a line of theirs says that one is missing.
    const isWarned = !isTrue && lines.some(({ type }) => LACKS.includes(type));
    expect(theirs.filter((body) => isRemoved(body) && !again.has(body) && !isWarned)).toEqual([]);
    const ownWarns = (thread?.lines ?? []).some(({ type }) => LACKS.includes(type));
    const said = sent.map(({ body }) => body);
    const silent = said.filter((body, at) => {
      if (theirs.includes(body) || excused.get(who)?.has(body) === true) return false;
      // A server that said no to the word that takes a text back, and passed it on. A line says so here.
      if (!isTrue && takenBack.has(body) && ownWarns) return false;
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

const keepsEveryRule = async (seed: number, isFromBefore = false): Promise<void> => {
  const story: string[] = [];
  await run(seed, story, isFromBefore).catch((error: unknown) => {
    console.info([`seed ${String(seed)}`, ...story].join('\n'));
    throw error;
  });
};

describe('a server that lies at random, and is honest again', () => {
  it.each(Array.from({ length: COUNT }, (_, at) => FROM + at))(
    'keeps every rule: seed %s',
    (seed) => keepsEveryRule(seed),
    20_000,
  );
  it('really does what it says it does', () => {
    const all = [...happened].sort().map(([what, count]) => `${what}: ${String(count)}`);
    console.info(all.join('\n'));
    // The runs of the suite are always the same ones. Of others it takes more, so that it is no chance.
    const isSuite = FROM === 1 && COUNT === 60;
    const due = [
      ...(isSuite || COUNT >= 200 ? OFTEN : []),
      ...(COUNT >= 200 ? SELDOM : []),
      ...(COUNT >= 1_000 ? RARELY : []),
      ...(COUNT >= 10_000 ? HARDLY : []),
    ];
    expect(due.filter((what) => !happened.has(what))).toEqual([]);
  });
  it('makes nobody press "Send again" often', () => {
    console.info(
      `${String(pressed)} of ${String(COUNT)} runs needed "Send again": ` +
        `${String(presses.honest)} presses with an honest server, ${String(presses.lying)} with one that lies, ` +
        `${String(mostPresses)} at most in one run (seed ${String(mostAt)})`,
    );
    expect(mostPresses).toBeLessThanOrEqual(PRESSES_A_RUN);
    // Of a few runs the share says nothing.
    if (COUNT >= 1_000) expect((pressed / COUNT) * 100).toBeLessThanOrEqual(PRESSED_OF_100);
  });
});

// Runs that broke a rule once. They come last: what the runs above
// have to bring about is counted without them.
describe('a run that broke a rule before', () => {
  it.each([
    6054, 7216, 6001833, 6003474, 6007249, 6007266, 6011964, 6014661, 30001507, 30002693, 30003705,
    30004771, 30009405, 30009625, 30010947,
  ])('keeps every rule now: seed %s', (seed) => keepsEveryRule(seed, true), 20_000);
  // Since the server may be set back to an earlier day, the same number is another run.
  it.each([
    40200398, 40200696, 40200825, 40201497, 50001132, 50005842, 50006064, 50006325, 50006472,
    50006580, 50007750, 50008650, 50008974, 50010066, 50010423, 50011020, 50011350, 50012580,
    50014473, 50005721, 50009174, 50012594, 50013154, 40000711, 40006050, 40006830, 40014258,
  ])('keeps every rule now, and was set back: seed %s', (seed) => keepsEveryRule(seed), 20_000);
});
