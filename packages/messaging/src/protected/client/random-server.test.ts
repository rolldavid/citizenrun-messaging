import { describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { Line } from './rows.ts';

// Two people write to each other over a server that lies at random, among strangers, and is honest again in
// the end. Nobody knows beforehand what goes wrong: the rules below hold after every run. A run is told by
// its seed alone. More of them: PROTECTED_SEEDS=1000:500 runs five hundred from the thousandth on.

type Fetched = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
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

async function run(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const world = new World();
  const { office } = world;
  const lies: {
    envelopes: string | null;
    queues: string | null;
    place: number;
    faults: number;
    /** Whom it lies to; null: to both. */
    to: Uuid | null;
  } = { envelopes: null, queues: null, place: 0, faults: 0, to: null };
  lyingServer(world, (account, route, answer) => {
    if (lies.to !== null && account !== lies.to) return answer;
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
    if (kind < 2) return kind === 0 ? 'lost' : 'unanswered';
    const [status, code] = random.of(REFUSALS);
    return new ServerRefusal(status, code, status === 429 ? 1 + random(30) : null);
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
  let count = 0;
  const write = async (who: Device, word = 'text'): Promise<string> => {
    count += 1;
    const body = `${word} ${String(count)} of ${who === ann ? 'Ann' : 'Ben'}`;
    written.get(who)?.push(body);
    await who.write(await chatOf(who), body);
    return body;
  };
  /** People say yes to each other, and to nobody else. */
  const accept = async (who: Device): Promise<void> => {
    for (const { chat, other: person, isRequest } of await chatsOf(who.engine).list(null)) {
      if (isRequest && person === other(who).account) {
        await who.engine.accept(chat).catch(() => undefined);
      }
    }
  };
  const warned = async (who: Device): Promise<number> =>
    (await who.lines(await chatOf(who))).filter(({ type }) => WARNS.includes(type)).length;

  // The lists that are true, and one that is not for each of them.
  let version = 5_000;
  const falseLists = new Map<Uuid, string>();
  for (const [at, { account }] of both.entries()) {
    const input = { account, deviceClass: 'web', keep: 'session' } as const;
    const stranger = await kit().cores(900 + at)({ ...input, records: [], log: null });
    await stranger.begin(office.now);
    const { entry } = await stranger.lists.first(office.now);
    falseLists.set(account, Buffer.from(entry).toString('base64url'));
  }
  const truth = new Map(both.map(({ account }) => [account, office.people.get(account)?.entries]));
  const name = (account: Uuid, entries: readonly string[]): void => {
    version += 1;
    office.people.set(account, { entries: [...entries], version });
    for (const { people } of office.chats.values()) {
      if (people.has(account)) people.set(account, version);
    }
  };
  const forgotten: Parameters<typeof office.chats.set>[] = [];
  const honest = (): void => {
    // Two people have one chat, and the server cannot keep two: the later one stays.
    const shared = [...office.chats.values()]
      .filter(({ people }) => both.every(({ account }) => people.has(account)))
      .sort((one, two) => two.since - one.since);
    for (const { chat } of shared.slice(1)) office.chats.delete(chat);
    Object.assign(lies, { envelopes: null, queues: null, place: 0, faults: 0, to: null });
    for (const [account, entries] of truth) {
      if (office.people.get(account)?.entries.join() !== entries?.join()) {
        name(account, entries ?? []);
      }
    }
  };

  const LIES: (() => void)[] = [
    () => (lies.envelopes = random.of(Object.keys(ENVELOPES))),
    () => (lies.envelopes = random.of(Object.keys(ENVELOPES))),
    () => (lies.queues = random.of(Object.keys(QUEUES))),
    () => (lies.place = random(7) - 3),
    () => (lies.faults = random.of([5, 20, 60, 100])),
    () => (lies.to = random.of([null, ann.account, ben.account])),
    () => {
      const [entry] = [...office.chats].filter(([, { kind }]) => kind === 'dm').slice(random(2));
      if (entry === undefined) return;
      office.chats.delete(entry[0]);
      if (random(2) === 0) forgotten.push(entry);
    },
    () => {
      const again = forgotten.pop();
      if (again !== undefined && !office.chats.has(again[0])) office.chats.set(...again);
    },
    () => {
      const { account } = random.of(both);
      name(account, [falseLists.get(account) ?? '']);
    },
    honest,
  ];
  const DOES: (() => Promise<unknown>)[] = [
    () => write(random.of(both)),
    () => write(random.of(both)),
    () => random.of(both).engine.look(),
    async () => {
      for (const who of both) {
        await who.engine.sync();
        await world.settled();
        await accept(who);
      }
    },
    () => random.of(both).restart(),
    async () => {
      const eve = await world.device(`eve${String(strangers.length)}`);
      strangers.push(eve);
      await eve.write(await eve.engine.begin(random.of(both).account), 'buy this');
    },
    () => Promise.resolve((office.hasFrames = random(2) === 0)),
  ];

  // Half of them know each other before.
  if (random(2) === 0) {
    await write(ann);
    await ben.engine.sync();
    await accept(ben);
    await write(ben);
    await world.pass(MINUTE);
  }
  const warnings = new Map(both.map((who) => [who, 0]));
  const steps = 6 + random(12);
  for (let step = 0; step < steps; step += 1) {
    if (random(2) === 0) random.of(LIES)();
    await random.of(DOES)();
    await world.pass(random.of([1, 5, MINUTE, 600, 3_600, DAY]));
    for (const who of both) {
      // No line that warns is taken away by anything a server does.
      const now = await warned(who);
      expect(now).toBeGreaterThanOrEqual(warnings.get(who) ?? 0);
      warnings.set(who, now);
    }
  }

  // Honest from here on. Whoever opens the application sees what is there within a day.
  honest();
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
  for (const who of both) {
    const chat = await chatOf(who);
    const thread = await chatsOf(who.engine).thread({ chat, before: null, limit: 500 });
    for (const line of thread?.lines ?? []) {
      const body = line.type === 'text' && line.content?.t === 'text' ? line.content.body : null;
      if (line.type !== 'text' || !line.mayBeUnread || !last.includes(body ?? '')) continue;
      await chatsOf(who.engine).sendAgain({ message: line.message });
    }
  }
  for (let hour = 0; hour < 4; hour += 1) {
    for (const who of both) {
      await who.engine.look();
      await world.settled();
    }
    await world.pass(3 * 3_600);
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
    expect(new Set(theirs).size).toBe(theirs.length);
    expect(theirs.filter((body) => written.get(from)?.includes(body) !== true)).toEqual([]);
    // "Sent" says that the other one can open it. Else a line of theirs, or the text itself, says so.
    const thread = await chatsOf(from.engine).thread({
      chat: await chatOf(from),
      before: null,
      limit: 500,
    });
    const said = (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.isOwn && line.state === 'sent' && !line.mayBeUnread
        ? [line.content?.t === 'text' ? (line.content.body ?? '') : '']
        : [],
    );
    const silent = said.filter((body, at) => {
      if (theirs.includes(body)) return false;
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
      await run(seed);
    },
    20_000,
  );
});
