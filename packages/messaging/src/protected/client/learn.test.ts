import { describe, expect, it } from 'vitest';

import type { ContactView, ProtectedCore, ProtectedError, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';

// Whatever a server answers about somebody's list, in whatever order: random sequences of true, cut,
// forged, former and doubled lists beside a model that is much simpler than the cores. Both cores run the
// same sequences. When one fails, its number and the answers up to there stand in the message.

const ADA = '00000000-0000-4000-8000-000000616461';
const BEN = '00000000-0000-4000-8000-00000062656e';
const start = kit().start();
const [SEQUENCES, STEPS, LENGTH] = [40, 30, 4];
/** The first ones are Ben's own, one after the other. The others a server made. */
const [TRUE_ONES, ALL] = [5, 11];

/** One entry. A twin is the second one that was signed under the same number. */
type Entry = { of: number; number: number; isTwin: boolean; bytes: Uint8Array; hash: string };
type Identity = { core: ProtectedCore; chain: Entry[]; twins: Entry[] };

let made = 0;
async function device(account: Uuid): Promise<ProtectedCore> {
  made += 1;
  const open = kit().cores(700 + made);
  const core = await open({ account, deviceClass: 'web', keep: 'session', records: [], log: null });
  await core.begin(start);
  return core;
}
/** The hash of the last entry, as somebody reads it who knows nothing yet. */
async function hashOf(account: Uuid, entries: readonly Uint8Array[]): Promise<string> {
  const reader = await device('00000000-0000-4000-8000-000000000001');
  const given = { account, entries, proof: null, handle: null, now: start };
  return (await reader.lists.learn(given)).contact.list?.hash ?? '';
}
async function identity(account: Uuid, of: number, length = LENGTH): Promise<Identity> {
  const core = await device(account);
  const [chain, twins]: [Entry[], Entry[]] = [[], []];
  const entry = async (bytes: Uint8Array, isTwin = false): Promise<Entry> => {
    const hash = await hashOf(account, [...chain.map((one) => one.bytes), bytes]);
    return { of, number: chain.length + 1, isTwin, bytes, hash };
  };
  const one = (await core.lists.first(start)).entry;
  await core.lists.accepted(one);
  chain.push(await entry(one));
  while (chain.length < length) {
    const twin = (await core.lists.replace(start)).entry;
    twins.push(await entry(twin, true));
    // Given up, and kept all the same by whoever it was sent to.
    await core.lists.release(twin);
    const secret = { type: 'prf', credential: 'YQ', output: new Uint8Array(32) } as const;
    const next =
      chain.length % 2 === 1
        ? await core.recovery.create(secret, start)
        : await core.recovery.remove(start);
    await core.lists.accepted(next.entry);
    chain.push(await entry(next.entry));
  }
  return { core, chain, twins };
}

/** What a device has to know after everything it was told. */
class Model {
  current: number | null = null;
  /** The identities before, the oldest first. */
  former: number[] = [];
  readonly known = new Map<number, Entry[]>();
  readonly doubled = new Set<number>();
  changedAt: number | null = null;
  isCompared = false;

  /** The device knows another entry under a number of this answer. */
  differs(of: number, answer: readonly Entry[]): boolean {
    const known = this.known.get(of) ?? [];
    return answer.some(
      (entry) =>
        entry.of === of && entry.number <= known.length && known[entry.number - 1] !== entry,
    );
  }
  /** The whole list of one identity, with nothing missing that is known: what an honest server gives. */
  isHonest(answer: readonly Entry[]): boolean {
    const of = answer.at(-1)?.of ?? -1;
    return (
      answer.every((entry, at) => entry.of === of && entry.number === at + 1) &&
      answer.length >= (this.known.get(of)?.length ?? 0) &&
      !this.differs(of, answer)
    );
  }
  take(answer: readonly Entry[], now: number): void {
    const newest = answer.at(-1)?.of;
    if (newest === undefined) return;
    const held = [...this.former.slice(-5), ...(this.current === null ? [] : [this.current])];
    for (const of of held) if (this.differs(of, answer)) this.doubled.add(of);
    const known = this.known.get(newest) ?? [];
    for (const entry of answer.filter(({ of }) => of === newest)) {
      if (entry.number <= known.length && known[entry.number - 1] !== entry) break;
      if (entry.number === known.length + 1) known.push(entry);
    }
    this.known.set(newest, known);
    if (this.current !== null && this.current !== newest) {
      this.former = [...this.former.filter((of) => of !== newest), this.current];
      this.changedAt = now;
      this.isCompared = false;
    }
    this.current = newest;
  }
}

const people = Promise.all(Array.from({ length: ALL }, async (_, of) => identity(BEN, of)));
const others = Promise.all(Array.from({ length: 7 }, async (_, at) => identity(ADA, at + 1)));
/** The same numbers for both cores. */
function randomBy(seed: number) {
  let state = seed * 7_919 + 13;
  return (below: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

/** Of every answer in turn: the state of the list after it, or why it was refused. */
const outcomes: string[] = [];

type Teller = {
  random: (below: number) => number;
  people: readonly Identity[];
  /** The true ones that have been, the present one last, and how long its list is by now. */
  truth: { of: number; length: number };
  /** The first false one, and whether the person begins again now and then. */
  falseFrom: number;
  mayChange: boolean;
};
const chainOf = (teller: Teller, of: number, length: number): Entry[] =>
  (teller.people[of]?.chain ?? []).slice(0, length);
const KINDS = ['true', 'cut', 'forged', 'wrapped', 'former', 'doubled', 'rest', 'new'] as const;

function answerOf(teller: Teller, model: Model): { kind: string; answer: Entry[] } {
  const { random, truth } = teller;
  const kind = KINDS[random(KINDS.length)] ?? 'true';
  const longest = teller.people[truth.of]?.chain.length ?? 0;
  const falseOne = teller.falseFrom + random(teller.people.length - teller.falseFrom);
  const anyOne = random(3) === 0 ? truth.of : random(2) === 0 ? random(truth.of + 1) : falseOne;
  const mine = () => chainOf(teller, truth.of, truth.length);
  switch (kind) {
    case 'cut':
      return { kind, answer: chainOf(teller, truth.of, 1 + random(truth.length)) };
    case 'forged':
      return { kind, answer: chainOf(teller, falseOne, 1 + random(LENGTH)) };
    case 'wrapped': {
      const other = chainOf(teller, anyOne, 1 + random(2));
      return { kind, answer: random(2) === 0 ? [...other, ...mine()] : [...mine(), ...other] };
    }
    case 'former':
      return { kind, answer: chainOf(teller, anyOne, 1 + random(LENGTH)) };
    case 'doubled': {
      const at = random(LENGTH - 1);
      const twin = teller.people[anyOne]?.twins[at];
      const front = random(3) === 0 ? chainOf(teller, falseOne, 1) : [];
      return {
        kind,
        answer: [...front, ...chainOf(teller, anyOne, at + 1), ...(twin ? [twin] : [])],
      };
    }
    case 'rest':
      return { kind, answer: mine().slice(model.known.get(truth.of)?.length ?? 0) };
    case 'new':
      if (teller.mayChange && truth.of < TRUE_ONES - 2) {
        teller.truth = { of: truth.of + 1, length: 1 };
      }
      return { kind, answer: chainOf(teller, teller.truth.of, teller.truth.length) };
    case 'true':
      truth.length = Math.min(longest, truth.length + random(2));
      return { kind, answer: mine() };
  }
}

/** One answer, and everything that has to hold after it. */
async function tell(
  core: ProtectedCore,
  account: Uuid,
  model: Model,
  answer: readonly Entry[],
  now: number,
): Promise<ContactView> {
  const before = await core.lists.contact(account, now);
  const newest = answer.at(-1)?.of;
  const entries = answer.map(({ bytes }) => bytes);
  const learned = await core.lists
    .learn({ account, entries, proof: null, handle: null, now })
    .catch((error: unknown) => {
      outcomes.push((error as ProtectedError).code);
      expect(error).toMatchObject({ code: expect.stringMatching(/^list_/) as unknown });
      return null;
    });
  const seen = await core.lists.contact(account, now);
  if (learned === null) {
    expect(model.isHonest(answer) && !model.doubled.has(newest ?? -1)).toBe(false);
    // What is known of the present one is nothing an answer is refused for.
    if (answer.every(({ of }) => of === model.current)) {
      expect(answer.some(({ number }, at) => number !== (answer[0]?.number ?? 1) + at)).toBe(true);
    }
    expect(seen).toEqual(before);
    return seen;
  }
  if (newest !== undefined && newest !== model.current) {
    expect(model.doubled.has(newest), 'a doubled one never comes back').toBe(false);
  }
  outcomes.push(seen.state);
  model.take(answer, now);
  expect(learned.contact).toEqual(seen);
  const known = model.known.get(model.current ?? -1) ?? [];
  // It ends with the newest identity of the answer, and with everything that was ever known of it.
  expect(seen.list).toMatchObject({ number: known.length, hash: known.at(-1)?.hash });
  expect(seen.state === 'fraud').toBe(model.doubled.has(model.current ?? -1));
  expect(seen.identityChangedAt).toBe(model.changedAt);
  if (account === BEN) {
    const isTrue = model.isCompared && !model.doubled.has(model.current ?? -1);
    expect(seen.compared?.stillTrue ?? false).toBe(isTrue);
  }
  return seen;
}

/** Ada begins a chat, Ben accepts it, and each reads the other. */
async function write(ada: ProtectedCore, ben: ProtectedCore, number: number, now: number) {
  const chat = `00000000-0000-4000-8000-00000000c${String(number).padStart(3, '0')}`;
  const { packages } = await ben.packages.make(1, false, now);
  const { prepared } = await ada.chats.start({
    chat,
    kind: 'dm',
    period: 1,
    roster: [
      { account: ADA, role: 'member' },
      { account: BEN, role: 'member' },
    ],
    packages: packages.map((one) => ({ ...ben.device, package: one.package })),
    previousPlace: null,
    now,
  });
  await ada.chats.started(chat, prepared.attempt, now);
  const { invitation } = prepared;
  if (invitation === null) throw new Error('nobody was let in');
  await ben.chats.join({
    welcome: invitation.welcome,
    secrets: invitation.devices[0]?.secrets ?? new Uint8Array(),
    tree: invitation.tree.map(({ bytes }) => bytes),
    roster: invitation.roster,
    place: 1,
    expected: { chat, kind: 'dm', period: 1, people: [ADA, BEN] },
    now,
  });
  await ben.chats.acceptRequest(chat, now);
  for (const [at, [from, to]] of [
    [ada, ben],
    [ben, ada],
  ].entries() as Iterable<[number, [ProtectedCore, ProtectedCore]]>) {
    const message = `00000000-0000-4000-8000-00000000d00${String(at)}`;
    const content = { t: 'text', body: 'Hello', files: [] } as const;
    const text = { chat, message, time: now, replyTo: null, content, files: [] };
    const { envelope: bytes } = await from.chats.seal(text);
    const place = at + 2;
    const envelope = { chat, period: 1, place, kind: 'text', message, bytes } as const;
    for (const one of [from, to]) {
      expect((await one.chats.open(envelope, now)).item).toMatchObject({ type: 'text', content });
    }
  }
}

const numbers = Array.from({ length: SEQUENCES }, (_, at) => at + 1);
const told = (steps: readonly string[]) => `after ${steps.join(', ')}`;
const named = (kind: string, answer: readonly Entry[]) =>
  `${kind} ${answer.map((e) => `${String(e.of)}/${String(e.number)}${e.isTwin ? 'x' : ''}`).join(' ')}`;

describe('any sequence of answers', () => {
  it.each(numbers)(
    'leaves what is known of a person whole, and lets the truth come back: %i',
    async (seed) => {
      const random = randomBy(seed);
      const { core: ada, chain } = await identity(ADA, 0, 1);
      const model = new Model();
      const truth = { of: 0, length: 1 };
      const teller: Teller = {
        random,
        people: await people,
        truth,
        falseFrom: TRUE_ONES,
        mayChange: true,
      };
      const steps: string[] = [];
      let now = start;
      try {
        for (let step = 0; step < STEPS; step += 1) {
          now += 60;
          const { kind, answer } = answerOf(teller, model);
          steps.push(named(kind, answer));
          const seen = await tell(ada, BEN, model, answer, now);
          if (seen.list !== null && seen.state !== 'fraud' && random(4) === 0) {
            const { code } = await ada.numbers.make(BEN, now);
            expect((await ada.numbers.confirm(BEN, code, now)).matches).toBe(true);
            model.isCompared = true;
          }
        }
        // The server is honest again. When Ben signed two lists himself, he has to begin again.
        now += 60;
        const isDoubled = () => {
          const { of } = teller.truth;
          return model.doubled.has(of) || model.differs(of, chainOf(teller, of, LENGTH));
        };
        while (isDoubled()) teller.truth = { of: teller.truth.of + 1, length: 1 };
        const answer = chainOf(teller, teller.truth.of, LENGTH);
        steps.push(named('honest', answer));
        const seen = await tell(ada, BEN, model, answer, now);
        expect(seen.list?.hash).toBe(answer.at(-1)?.hash);
        expect(seen.state).not.toBe('fraud');
        const ben = teller.people[teller.truth.of]?.core;
        if (ben === undefined) throw new Error('no such identity');
        const entries = chain.map(({ bytes }) => bytes);
        await ben.lists.learn({ account: ADA, entries, proof: null, handle: null, now });
        await write(ada, ben, seed, now);
      } catch (error) {
        throw new Error(told(steps), { cause: error });
      }
    },
    60_000,
  );

  it.each(numbers.slice(0, 15))(
    'does the same to the own list, and the device comes back: %i',
    async (seed) => {
      const random = randomBy(1_000 + seed);
      const own = await identity(ADA, 0);
      const model = new Model();
      model.current = 0;
      model.known.set(0, [...own.chain]);
      const truth = { of: 0, length: LENGTH };
      const people = [own, ...(await others)];
      const teller: Teller = { random, people, truth, falseFrom: 1, mayChange: false };
      const steps: string[] = [];
      let now = start;
      try {
        for (let step = 0; step < STEPS; step += 1) {
          now += 60;
          const { kind, answer } = answerOf(teller, model);
          steps.push(named(kind, answer));
          await tell(own.core, ADA, model, answer, now);
          const { state } = await own.core.begin(now);
          expect(state).toBe(model.current === 0 ? 'active' : 'replaced');
        }
        const isDoubled = model.doubled.has(0);
        const isLost = isDoubled && model.current !== 0;
        const answer = own.chain;
        steps.push(named('honest', answer));
        await tell(own.core, ADA, model, answer, now);
        expect((await own.core.begin(now)).state).toBe(isLost ? 'replaced' : 'active');
        const secret = { type: 'prf', credential: 'YQ', output: new Uint8Array(32) } as const;
        const next = own.core.recovery.create(secret, now);
        if (isLost) await expect(next).rejects.toMatchObject({ code: 'device_not_active' });
        else if (isDoubled) await expect(next).rejects.toMatchObject({ code: 'own_list_fraud' });
        else {
          // It has one already. Everything a device signs is open to it again.
          await expect(next).rejects.toMatchObject({ code: 'list_invalid' });
          const { entry } = await own.core.recovery.remove(now);
          expect((await own.core.lists.accepted(entry)).list.number).toBe(LENGTH + 1);
        }
      } catch (error) {
        throw new Error(told(steps), { cause: error });
      }
    },
    60_000,
  );

  // Another number here means that a rule has changed. Then it has to in both cores.
  it('is answered in the same way by both cores', () => {
    const all = outcomes.length;
    if (all < SEQUENCES * STEPS) return;
    let sum = 0;
    for (const sign of outcomes.join())
      sum = (sum * 31 + (sign.codePointAt(0) ?? 0)) % 1_000_000_007;
    expect([all, sum]).toEqual([1_705, 89_082_985]);
  });
});
