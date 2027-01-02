import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  ChangeInput,
  ChatRequest,
  StartInput,
  DevicePackage,
  Envelope,
  Invitation,
  LogKeys,
  LogName,
  LogProof,
  LogState,
  OpenedText,
  ProtectedContent,
  ProtectedCore,
  Role,
  StateWrite,
  Uuid,
} from '../types.ts';
import { PROTECTED_LIMITS } from '../types.ts';
import {
  FAKE_MARK,
  fakeCores,
  fakeHash,
  fakeLogKeys,
  fakeLogProof,
  fakeLogState,
  fittingDevices,
  fittingPeople,
  heirIn,
  nextSince,
  readFake,
} from './fake-core.ts';
import { addPasskey, hold, keyFor, touch } from './passkeys.ts';

const ANN = '00000000-0000-4000-8000-00000000000a';
const BEN = '00000000-0000-4000-8000-00000000000b';
const CAT = '00000000-0000-4000-8000-00000000000e';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const NOW = 1_800_000_000;
const TWO = [
  { account: ANN, role: 'member' },
  { account: BEN, role: 'member' },
] as const;

/** The person says yes to what is open now. */
const saysYes = async ({ chats }: ProtectedCore, chat: Uuid) =>
  chats.acceptRequest(chat, (await chats.status(chat, NOW)).request, NOW);

const say = (body: string): ProtectedContent => ({ t: 'text', body, files: [] });
let count = 0;
const newId = (): Uuid => {
  count += 1;
  return `00000000-0000-4000-9000-${String(count).padStart(12, '0')}`;
};

/** What the app of these tests carries of the log. */
const LOG = fakeLogKeys({ epoch: 0, root: fakeHash('root 0') });

/** The server of these tests: lists, log and one queue for each chat. */
class Server {
  readonly entries = new Map<Uuid, Uint8Array[]>();
  readonly queues = new Map<Uuid, Envelope[]>();
  epoch = 1;

  get state(): LogState {
    return { epoch: this.epoch, root: fakeHash(`root ${String(this.epoch)}`) };
  }

  /** The place of a start, which has no bytes. */
  begin(chat: Uuid): void {
    this.add(chat, 'change', new Uint8Array());
  }

  add(
    chat: Uuid,
    kind: Envelope['kind'],
    bytes: Uint8Array,
    message: Uuid | null = null,
  ): Envelope {
    const queue = this.queues.get(chat) ?? [];
    this.queues.set(chat, queue);
    const envelope = { chat, period: 1, place: queue.length + 1, kind, message, bytes };
    queue.push(envelope);
    return envelope;
  }

  after(chat: Uuid, place: number): Envelope[] {
    return (this.queues.get(chat) ?? []).slice(place);
  }
}

class Device {
  readonly store = new Map<string, Uint8Array>();
  readonly core: ProtectedCore;
  readonly server: Server;
  constructor(core: ProtectedCore, server: Server) {
    this.core = core;
    this.server = server;
  }

  keep(writes: readonly StateWrite[]): void {
    for (const { key, value } of writes) {
      if (value === null) {
        this.store.delete(key);
      } else {
        this.store.set(key, value);
      }
    }
  }

  async publish(entry: Uint8Array): Promise<void> {
    const { account } = this.core.device;
    this.server.entries.set(account, [...(this.server.entries.get(account) ?? []), entry]);
    this.keep((await this.core.lists.accepted(entry)).writes);
  }

  async learn(account: Uuid) {
    const list = await this.core.lists.contact(account, NOW);
    const entries = this.server.entries.get(account) ?? [];
    const learned = await this.core.lists.learn({
      account,
      entries: entries.filter(
        (bytes) =>
          entryOf(bytes).identity !== list.list?.identity ||
          entryOf(bytes).number > list.list.number,
      ),
      proof: this.proof(account),
      handle: null,
      now: NOW,
    });
    this.keep(learned.writes);
    return learned;
  }

  proof(account: Uuid) {
    const entries = this.server.entries.get(account) ?? [];
    const views = entries.map((bytes) => entryOf(bytes));
    return fakeLogProof(
      { type: 'account', account },
      views.map((value, at) => ({
        value: {
          type: 'account',
          identity: value.identity,
          number: value.number,
          listHash: value.hash,
        },
        epoch: at + 1,
      })),
      this.server.state,
      NOW,
    );
  }

  /** What this device made last: under this name it is told the answer. */
  attempt: Uuid = CHAT;
  async begin(input: StartInput) {
    const begun = await this.core.chats.start(input);
    this.attempt = begun.prepared.attempt;
    return begun;
  }
  async taken(chat: Uuid) {
    const told = await this.core.chats.started(chat, this.attempt, NOW);
    this.keep(told.writes);
    return told;
  }
  async refused(chat: Uuid): Promise<void> {
    this.keep((await this.core.chats.dropped(chat, this.attempt)).writes);
  }

  async start(
    chat: Uuid,
    kind: 'dm' | 'own',
    packages: { account: Uuid; device: Uuid; package: Uint8Array }[],
  ) {
    const { prepared, writes } = await this.begin({
      chat,
      kind,
      period: 1,
      roster: kind === 'own' ? [{ account: this.core.device.account, role: 'owner' }] : TWO,
      packages,
      previousPlace: null,
      now: NOW,
    });
    this.keep(writes);
    expect(prepared.place).toBe(1);
    this.server.begin(chat);
    await this.taken(chat);
    return prepared;
  }

  async send(chat: Uuid, content: ProtectedContent, files: Uint8Array[] = []) {
    const message = newId();
    const sealed = await this.core.chats.seal({
      chat,
      message,
      time: NOW,
      replyTo: null,
      content,
      files,
    });
    this.keep(sealed.writes);
    this.server.add(chat, 'text', sealed.envelope, message);
    return sealed;
  }

  async read(chat: Uuid) {
    const { place } = await this.core.chats.status(chat, NOW);
    const items = [];
    for (const envelope of this.server.after(chat, place)) {
      const opened = await this.core.chats.open(envelope, NOW);
      this.keep(opened.writes);
      items.push(opened.item);
    }
    return items;
  }
}

/** What the server reads of an entry: this core hides nothing. */
function entryOf(bytes: Uint8Array): { identity: string; number: number; hash: string } {
  const text = Buffer.from(bytes).toString('utf8').slice(FAKE_MARK.length);
  const entry = JSON.parse(text) as { identity: string; number: number };
  return { ...entry, hash: fakeHash(text) };
}

const refOf = ({ core: { device: is } }: Device) => ({ account: is.account, device: is.device });
const bodies = (items: Awaited<ReturnType<Device['read']>>): (string | null)[] =>
  items
    .filter((item): item is OpenedText => item.type === 'text')
    .map((item) => (item.content.t === 'text' ? item.content.body : item.content.t));

async function device(server: Server, account: Uuid, log = LOG): Promise<Device> {
  const open = fakeCores();
  const core = await open({ account, deviceClass: 'ios', keep: 'trusted', records: [], log });
  const made = new Device(core, server);
  made.keep((await core.begin(NOW)).writes);
  return made;
}

async function first(server: Server, account: Uuid, log = LOG): Promise<Device> {
  const made = await device(server, account, log);
  await made.publish((await made.core.lists.first(NOW)).entry);
  await made.start(account, 'own', []);
  return made;
}

/** What the server hands to one of the devices that come in. */
function cutFor(invitation: Invitation | null, to: Device) {
  const { device: id } = to.core.device;
  const secrets = invitation?.devices.find((one) => one.device === id)?.secrets;
  if (invitation === null || secrets === undefined) {
    throw new Error('not invited');
  }
  const { welcome, roster } = invitation;
  return { welcome, secrets, roster, tree: invitation.tree.map((piece) => piece.bytes) };
}

async function pair(ofBen = LOG) {
  const server = new Server();
  const ann = await first(server, ANN);
  const ben = await first(server, BEN, ofBen);
  await ann.learn(BEN);
  await ben.learn(ANN);
  const { packages } = await ben.core.packages.make(1, false, NOW);
  const prepared = await ann.start(CHAT, 'dm', [
    { ...ben.core.device, package: packages[0]?.package ?? new Uint8Array() },
  ]);
  const joined = await ben.core.chats.join({
    ...cutFor(prepared.invitation, ben),
    place: 1,
    expected: { chat: CHAT, kind: 'dm', period: 1, people: [ANN, BEN] },
    now: NOW,
  });
  ben.keep(joined.writes);
  return { server, ann, ben, joined };
}
/** Ann, who leads it, Ben and Cat. The two know Ann's list alone. */
async function three() {
  const { ann, ben, server } = await pair();
  const cat = await first(server, CAT);
  await ann.learn(CAT);
  const packages = [];
  for (const one of [ben, cat]) {
    const made = await one.core.packages.make(1, false, NOW);
    packages.push({ ...one.core.device, package: made.packages[0]?.package ?? new Uint8Array() });
  }
  const group = newId();
  const { prepared } = await ann.begin({
    chat: group,
    kind: 'group',
    period: 1,
    roster: [
      { account: ANN, role: 'owner' },
      { account: BEN, role: 'member' },
      { account: CAT, role: 'member' },
    ],
    packages,
    previousPlace: null,
    invites: [BEN, CAT],
    now: NOW,
  });
  server.begin(group);
  for (const one of [ben, cat]) {
    await one.learn(ANN);
    await one.core.chats.join({
      ...cutFor(prepared.invitation, one),
      place: 1,
      expected: { chat: group, kind: 'group', period: 1, people: null },
      now: NOW,
    });
    one.keep((await saysYes(one.core, group)).writes);
  }
  return { server, ann, ben, cat, group };
}

it('names the one who follows an owner as the core and the server do', () => {
  type Placed = { account: Uuid; role: Role; since: number };
  type Cases = {
    numbers: {
      title: string;
      before: Placed[];
      change: { account: Uuid; role: Role | null }[];
      after: Placed[];
    }[];
    heirs: { title: string; roster: Placed[]; gone: Uuid[]; heir: Uuid | null }[];
  };
  const at = new URL('../../../../protected-core/check/heirs.json', import.meta.url);
  const cases = JSON.parse(readFileSync(at, 'utf8')) as Cases;
  for (const { title, roster, gone, heir } of cases.heirs) {
    expect(heirIn(roster, gone), title).toBe(heir);
  }
  for (const { title, before, change, after } of cases.numbers) {
    const next = nextSince(before);
    for (const { account, role, since } of after) {
      const same = before.find((person) => person.account === account && person.role === role);
      expect(same?.since ?? next, title).toBe(since);
      const isNamed = change.some((one) => one.account === account);
      expect(same !== undefined || isNamed, title).toBe(true);
    }
  }
});

it('counts the numbers of a whole history as the real core and a server do', () => {
  type Placed = { account: Uuid; role: Role; since: number };
  type History = {
    title: string;
    steps: { people: Placed[] }[];
    gone: Uuid[];
    heir: Uuid | null;
  };
  const at = new URL('../../../../protected-core/check/histories.json', import.meta.url);
  const { histories } = JSON.parse(readFileSync(at, 'utf8')) as { histories: History[] };
  for (const { title, steps, gone, heir } of histories) {
    let before: Placed[] = [];
    for (const { people } of steps) {
      const next = nextSince(before);
      for (const { account, role, since } of people) {
        const same = before.find((one) => one.account === account && one.role === role);
        expect(same?.since ?? next, title).toBe(since);
      }
      before = people;
    }
    expect(heirIn(before, gone), title).toBe(heir);
  }
});

it('names of the missing devices those that fit, one of each person first', () => {
  const of = (account: Uuid, device: string) => ({
    account,
    device: `${ANN.slice(0, -2)}${device}`,
  });
  const stay = [of(ANN, '11'), of(ANN, '12'), of(BEN, '21')];
  const [ann, ben, ben2] = [of(ANN, '13'), of(BEN, '22'), of(BEN, '23')];
  const [cat, cat2] = [of(CAT, '31'), of(CAT, '32')];
  const missing = [cat2, ann, ben2, ben, cat];
  expect(fittingDevices(missing, stay, 8, 3)).toEqual(missing);
  expect(fittingDevices(missing, stay, 6, 3)).toEqual([cat, ben, cat2]);
  expect(fittingDevices(missing, stay, 4, 3)).toEqual([cat]);
  expect(fittingDevices(missing, stay, 2, 3)).toEqual([]);
  // Two more people can come: a place stays free for each, and only first devices take it.
  expect(fittingDevices(missing, stay, 8, 5)).toEqual([cat, ben, cat2]);
  expect(fittingDevices(missing, stay, 6, 5)).toEqual([cat]);
  expect(fittingDevices([ann, ben], stay, 5, 5)).toEqual([]);
});

it('chooses whom a full group takes in, in the order they are named', () => {
  const [member, out] = [
    (account: Uuid) => ({ account, role: 'member' as const }),
    { account: BEN, role: null },
  ];
  const asked = [member(CAT), { account: ANN, role: 'admin' as const }, member(CHAT)];
  expect(fittingPeople([ANN, BEN], asked, 3)).toEqual({ fit: asked.slice(0, 2), waiting: [CHAT] });
  expect(fittingPeople([ANN, BEN], asked, 4)).toEqual({ fit: asked, waiting: [] });
  // Whoever goes makes room, wherever the change names them.
  expect(fittingPeople([ANN, BEN], [...asked, out], 3)).toEqual({
    fit: [...asked, out],
    waiting: [],
  });
  expect(fittingPeople([ANN, BEN], [member(CAT)], 2)).toEqual({ fit: [], waiting: [CAT] });
});

describe('the core of tests', () => {
  it('says what it is, on itself and on its bytes', async () => {
    const { ann, server } = await pair();
    expect(ann.core.isFake).toBe(true);
    await ann.send(CHAT, say('hello'));
    const bytes = server.queues.get(CHAT)?.at(-1)?.bytes ?? new Uint8Array();
    expect(Buffer.from(bytes).toString('utf8')).toContain(FAKE_MARK);
  });

  it('two people write to each other, the second one after accepting', async () => {
    const { ann, ben, joined } = await pair();
    expect(joined.status.state).toBe('request');
    await ann.send(CHAT, say('Hello Ben ✓'));
    expect(bodies(await ben.read(CHAT))).toEqual(['Hello Ben ✓']);
    await expect(ben.send(CHAT, say('too early'))).rejects.toMatchObject({ code: 'held' });
    await saysYes(ben.core, CHAT);
    await ben.send(CHAT, say('Hi'));
    expect(bodies(await ann.read(CHAT))).toEqual(['Hello Ben ✓', 'Hi']);
  });

  it('only the yes of the person ends a request, and no period does', async () => {
    const { ann, ben } = await pair();
    /** The chat begun anew by one of the two. The other one enters unless told otherwise. */
    const begin = async (by: Device, to: Device, period: number) => {
      const made = await to.core.packages.make(1, false, NOW);
      const { prepared, writes } = await by.begin({
        chat: CHAT,
        kind: 'dm',
        period,
        roster: TWO,
        packages: [{ ...to.core.device, package: made.packages[0]?.package ?? new Uint8Array() }],
        previousPlace: period - 1,
        now: NOW,
      });
      by.keep(writes);
      return async () => {
        const { status } = await to.core.chats.join({
          ...cutFor(prepared.invitation, to),
          place: period,
          expected: { chat: CHAT, kind: 'dm', period, people: [ANN, BEN] },
          now: NOW,
        });
        return status.state;
      };
    };
    const isAsked = async () => {
      expect((await ben.core.chats.status(CHAT, NOW)).state).toBe('request');
      await expect(ben.send(CHAT, say('from nobody'))).rejects.toMatchObject({ code: 'held' });
    };
    const started = async (one: Device) => (await one.taken(CHAT)).status.state;
    const loses = async (to: number) =>
      (await ben.core.chats.skip(CHAT, to, true, NOW)).status.state;

    // The other one begins anew, after a loss and without one.
    expect(await loses(1)).toBe('broken');
    const second = await begin(ann, ben, 2);
    expect(await started(ann)).toBe('active');
    expect(await second()).toBe('request');
    await isAsked();
    const third = await begin(ann, ben, 3);
    await started(ann);
    expect(await third()).toBe('request');
    // The own device begins nothing: its other devices would take that for a yes.
    await expect(begin(ben, ann, 4)).rejects.toMatchObject({ code: 'held' });
    await isAsked();
    expect(await loses(3)).toBe('broken');
    await expect(begin(ben, ann, 4)).rejects.toMatchObject({ code: 'held' });

    // The yes counts while the chat has to begin anew, and harms nothing when it is said again.
    for (const one of [ben, ben, ann]) await saysYes(one.core, CHAT);
    expect((await ben.core.chats.status(CHAT, NOW)).state).toBe('broken');
    const fourth = await begin(ben, ann, 4);
    await ben.send(CHAT, say('with the start'));
    expect(await started(ben)).toBe('active');
    expect(await fourth()).toBe('active');
    await ben.send(CHAT, say('and after it'));
  });

  it('reads a page like its envelopes one by one, and loses nothing when it was not stored', async () => {
    const { ann, ben } = await pair();
    for (const body of ['one', 'two', 'three', 'four', 'five']) await ann.send(CHAT, say(body));
    const good = ben.server.after(CHAT, 1);
    const { chats } = ben.core;
    const places = good.map(({ place }) => place);
    /** The application ends without having stored the page, or its transaction failed. */
    const again = async () => {
      await chats.unload(CHAT);
      const records = [...ben.store].map(([key, value]) => ({ key, value }));
      await chats.load(
        CHAT,
        records.filter(({ key }) => key.startsWith(`chat/${CHAT}/`)),
        NOW,
      );
    };
    ben.keep((await saysYes(ben.core, CHAT)).writes);
    const whole = await chats.openPage(good, NOW);
    expect(bodies([...whole.items])).toEqual(['one', 'two', 'three', 'four', 'five']);
    expect(whole).toMatchObject({ stopped: null, status: { place: places.at(-1) } });

    // Spoiled at the first place, in the middle and at the last one.
    for (const at of [0, 2, 4]) {
      await again();
      const page = good.map((one, i) =>
        i === at ? { ...one, bytes: Uint8Array.from([1, 2, 3]) } : one,
      );
      const read = await chats.openPage(page, NOW);
      expect(read.stopped).toBeNull();
      expect(read.items.map(({ type }) => type)).toEqual(
        good.map((_, i) => (i === at ? 'unreadable' : 'text')),
      );
      await again();
      const singles = [];
      for (const envelope of page) singles.push((await chats.open(envelope, NOW)).item);
      expect(read.items).toEqual(singles);
    }

    // A page in two parts, and what is given again after it was stored.
    await again();
    ben.keep((await chats.openPage(good.slice(0, 2), NOW)).writes);
    await again();
    expect(await chats.openPage(good.slice(0, 2), NOW)).toMatchObject({
      items: [],
      stopped: 'repeated',
      writes: [],
    });
    const rest = await chats.openPage(good.slice(2), NOW);
    expect(bodies([...rest.items])).toEqual(['three', 'four', 'five']);
    await expect(chats.openPage([], NOW)).rejects.toMatchObject({ code: 'malformed' });
  });

  it('says of a package from another time that a clock is wrong', async () => {
    const server = new Server();
    const ann = await first(server, ANN);
    const ben = await first(server, BEN);
    await ann.learn(BEN);
    const DAY = 86_400;
    const startWith = async (now: number) => {
      const [one] = (await ben.core.packages.make(1, false, now)).packages;
      const { account, device } = ben.core.device;
      const given = { account, device, package: one?.package ?? new Uint8Array() };
      return ann.start(CHAT, 'dm', [given]);
    };
    for (const now of [NOW + 3 * DAY, NOW - 84 * DAY]) {
      await expect(startWith(now)).rejects.toMatchObject({ code: 'clock_wrong' });
    }
    await startWith(NOW + 2 * DAY);
  });

  it('lets no phone that was lost bring anybody into the same period again', async () => {
    const { server, ann, ben: lost } = await pair();
    const begin = async (by: Device, period: number, previousPlace: number) => {
      const [one] = (await ann.core.packages.make(1, false, NOW)).packages;
      const { account, device: id } = ann.core.device;
      const { prepared } = await by.begin({
        chat: CHAT,
        kind: 'dm',
        period,
        roster: TWO,
        packages: [{ account, device: id, package: one?.package ?? new Uint8Array() }],
        previousPlace,
        now: NOW,
      });
      await by.taken(CHAT);
      return ann.core.chats.join({
        ...cutFor(prepared.invitation, ann),
        place: previousPlace + 1,
        expected: { chat: CHAT, kind: 'dm', period, people: [ANN, BEN] },
        now: NOW,
      });
    };
    server.entries.delete(BEN);
    const ben = await first(server, BEN);
    await ben.learn(ANN);
    await ann.learn(BEN);
    await begin(ben, 2, 1);

    expect((await ann.core.chats.skip(CHAT, 3, true, NOW)).status.state).toBe('broken');
    await lost.core.chats.forget(CHAT);
    await expect(begin(lost, 2, 3)).rejects.toMatchObject({ code: 'change_refused' });
    await begin(ben, 3, 4);
    expect((await ann.core.chats.status(CHAT, NOW)).period).toBe(3);
  });

  it('goes on after a restart from what was stored', async () => {
    const { ann, ben } = await pair();
    await ann.send(CHAT, say('one'));
    const records = [...ben.store].map(([key, value]) => ({ key, value }));
    const core = await fakeCores()({
      account: BEN,
      deviceClass: 'ios',
      keep: 'trusted',
      records: records.filter(({ key }) => !key.startsWith('chat/')),
      log: LOG,
    });
    expect((await core.begin(NOW)).state).toBe('active');
    expect(core.device.device).toBe(ben.core.device.device);
    await core.chats.load(
      CHAT,
      records.filter(({ key }) => key.startsWith(`chat/${CHAT}/`)),
      NOW,
    );
    const again = new Device(core, ben.server);
    expect(bodies(await again.read(CHAT))).toEqual(['one']);
  });

  it('links a second device by code; the chat needs a change before anything is sent', async () => {
    const { ann, ben, server } = await pair();
    await saysYes(ben.core, CHAT);
    const tablet = await device(server, ANN);
    // The server gives a list of its own: that lets nobody in, and this device signs for no other one.
    const deceived = await device(server, ANN);
    const forger = await device(server, ANN);
    const { entry: ofForger } = await forger.core.lists.first(NOW);
    const ofAnother = await deceived.core.link.show(NOW, [ofForger]);
    const isMismatch = { code: 'link_mismatch' };
    const refused = ann.core.link.read(ofAnother.text, ofAnother.offer, NOW);
    await expect(refused).rejects.toMatchObject(isMismatch);
    const entries = server.entries.get(ANN) ?? [];
    await expect(deceived.core.link.show(NOW, entries)).rejects.toMatchObject(isMismatch);
    await expect(tablet.core.link.show(NOW, [])).rejects.toMatchObject({ code: 'list_invalid' });
    const code = await tablet.core.link.show(NOW, entries);
    await expect(ben.core.link.read(code.text, code.offer, NOW)).rejects.toMatchObject({
      code: 'link_mismatch',
    });
    await expect(ann.core.link.read(code.text, code.offer, NOW + 601)).rejects.toMatchObject({
      code: 'link_expired',
    });
    const seen = await ann.core.link.read(code.text, code.offer, NOW);
    expect(seen.device).toBe(tablet.core.device.device);
    const approval = await ann.core.link.approve(seen.request, NOW);
    ann.keep(approval.writes);
    await ann.publish(approval.entry);
    const { place } = server.add(ANN, 'change', approval.ownChange.change);
    await ann.read(ANN);
    const given = {
      entries: server.entries.get(ANN) ?? [],
      answer: approval.answer,
      join: {
        ...cutFor(approval.ownChange.invitation, tablet),
        place,
        expected: { chat: ANN, kind: 'own', period: 1, people: [ANN] },
      },
    } as const;
    // An answer of somebody who never saw the code is not taken.
    const answer = Buffer.from(approval.answer).toString('utf8');
    const forged = Buffer.from(answer.replace(/"secret":"[^"]+"/, '"secret":"guessed"'));
    expect(forged.toString()).not.toBe(answer);
    await expect(
      tablet.core.link.finish({ ...given, answer: Uint8Array.from(forged) }, NOW),
    ).rejects.toMatchObject({ code: 'link_mismatch' });
    const done = await tablet.core.link.finish(given, NOW);
    expect(done.list.devices.map(({ isNew }) => isNew)).toEqual([false, true]);
    await expect(tablet.core.packages.make(1, false, NOW)).resolves.toBeDefined();
    await expect(tablet.send(ANN, say('no'))).rejects.toMatchObject({ code: 'device_not_active' });
    await tablet.send(ANN, { t: 'own_packages', device: tablet.core.device.device, count: 0 });
    await ann.read(ANN);
    await ann.send(ANN, { t: 'own_summary', contacts: 0, chats: 0 });
    await tablet.read(ANN);
    expect((await tablet.core.begin(NOW)).state).toBe('active');

    const { news } = await ben.learn(ANN);
    expect(news.map((entry) => entry.action)).toEqual(['add']);
    const status = await ben.core.chats.status(CHAT, NOW);
    expect(status).toMatchObject({ state: 'change_needed', needed: { remove: [] } });
    await expect(ben.send(CHAT, say('held'))).rejects.toMatchObject({ code: 'held' });
    const { packages } = await tablet.core.packages.make(1, false, NOW);
    const { prepared } = await ben.core.chats.change({
      chat: CHAT,
      add: [{ ...tablet.core.device, package: packages[0]?.package ?? new Uint8Array() }],
      remove: [],
      roster: [],
      now: NOW,
    });
    server.add(CHAT, 'change', prepared.change);
    expect(await ben.read(CHAT)).toMatchObject([{ type: 'change', isOwn: true }]);
    expect((await ben.core.chats.status(CHAT, NOW)).state).toBe('active');

    // The new device can be taken away, and cannot take away the old one.
    await expect(tablet.core.lists.remove(ann.core.device.device, NOW)).rejects.toMatchObject({
      code: 'passkey_needed',
    });
    await ann.publish((await ann.core.lists.remove(tablet.core.device.device, NOW)).entry);
    await ben.learn(ANN);
    expect((await ben.core.chats.status(CHAT, NOW)).needed?.remove).toEqual([
      { account: ANN, device: tablet.core.device.device },
    ]);
  });

  it('the first text goes with the start, before the server has answered', async () => {
    const server = new Server();
    const ann = await first(server, ANN);
    const ben = await first(server, BEN);
    await ann.learn(BEN);
    const chat = newId();
    const start = (packages: DevicePackage[]) =>
      ann.begin({
        chat,
        kind: 'dm',
        period: 1,
        roster: TWO,
        packages,
        previousPlace: null,
        now: NOW,
      });
    // Nobody of the other side has a package: the first text waits.
    await expect(start([])).rejects.toMatchObject({ code: 'held' });
    await expect(ann.core.chats.status(chat, NOW)).rejects.toBeDefined();
    // Keys under a name that is not theirs are of no use. Others have to be asked for.
    const own = await ann.core.packages.make(1, false, NOW);
    await expect(
      start([{ ...ben.core.device, package: own.packages[0]?.package ?? new Uint8Array() }]),
    ).rejects.toMatchObject({ code: 'change_refused' });
    const { packages } = await ben.core.packages.make(1, false, NOW);
    const { status } = await start([
      { ...ben.core.device, package: packages[0]?.package ?? new Uint8Array() },
    ]);
    expect(status).toMatchObject({ state: 'starting', place: 1, isChangeNeeded: false });
    expect((await ann.send(chat, say('first'))).status.state).toBe('starting');
    expect((await ann.taken(chat)).status.state).toBe('active');
  });

  it('names the numbers of refused texts, and counts only what is really missing', async () => {
    const { ann, ben, server } = await pair();
    const seal = (message: Uuid) =>
      ann.core.chats.seal({
        chat: CHAT,
        message,
        time: NOW,
        replyTo: null,
        content: say(message),
        files: [],
      });
    const ids = [1, 2, 3, 4].map((at) => `00000000-0000-4000-8000-0000000001${String(at)}0`);
    const [first = '', refused = '', lost = '', last = ''] = ids;
    server.add(CHAT, 'text', (await seal(first)).envelope, first);
    await seal(refused);
    await ann.core.chats.unsent(CHAT, refused);
    await ann.core.chats.unsent(CHAT, refused);
    const again = await seal(refused);
    server.add(CHAT, 'text', again.envelope, refused);
    expect(await ben.read(CHAT)).toMatchObject([{ missingBefore: 0 }, { missingBefore: 0 }]);
    // An answer that was lost is not a no.
    await seal(lost);
    server.add(CHAT, 'text', (await seal(last)).envelope, last);
    expect(await ben.read(CHAT)).toMatchObject([{ missingBefore: 1 }]);
  });

  it('a device that lost a change is taken in again and goes on counting', async () => {
    const { ann, ben, server } = await pair();
    await saysYes(ben.core, CHAT);
    await ben.send(CHAT, say('before'));
    await ann.read(CHAT);
    // Only a device that cannot follow has something to take as it is.
    await expect(ben.core.chats.askAgain(CHAT, NOW, fakeHash('people'))).rejects.toMatchObject({
      code: 'held',
    });
    await ben.core.chats.skip(CHAT, 2, true, NOW);
    expect((await ben.core.chats.status(CHAT, NOW)).state).toBe('broken');
    const { package: again } = await ben.core.chats.askAgain(CHAT, NOW);
    const { prepared } = await ann.core.chats.change({
      chat: CHAT,
      add: [{ ...ben.core.device, package: again }],
      remove: [ben.core.device],
      roster: [],
      now: NOW,
    });
    const { place } = server.add(CHAT, 'change', prepared.change);
    await ann.read(CHAT);
    const { status } = await ben.core.chats.join({
      ...cutFor(prepared.invitation, ben),
      place,
      expected: { chat: CHAT, kind: 'dm', period: 1, people: [ANN, BEN] },
      now: NOW,
    });
    expect(status).toMatchObject({ state: 'active', place });
    await ben.send(CHAT, say('after'));
    expect(await ann.read(CHAT)).toMatchObject([{ type: 'text', missingBefore: 0 }]);
  });

  it('a text says which one its author had read last', async () => {
    const { ann, ben, server } = await pair();
    await saysYes(ben.core, CHAT);
    const first = await ann.send(CHAT, say('Shall I keep the house?'));
    await ben.read(CHAT);
    // Ann goes on before the answer is there. The server gives both their places.
    const second = await ben.core.chats.seal({
      chat: CHAT,
      message: newId(),
      time: NOW,
      replyTo: null,
      content: say('Yes'),
      files: [],
    });
    await ann.send(CHAT, say('Or shall I sell it?'));
    server.add(CHAT, 'text', second.envelope, second.message);
    expect(await ann.read(CHAT)).toMatchObject([
      { message: first.message, authorRead: null },
      { authorRead: null },
      {
        message: second.message,
        authorRead: { place: 2, message: first.message, mark: first.mark },
      },
    ]);
  });

  it('says what was read of the other person and how much of theirs was missing', async () => {
    const { ann, ben } = await pair();
    await saysYes(ben.core, CHAT);
    const words = (chat: Uuid, content = say('on')) => ({
      ...{ chat, message: newId(), time: NOW, replyTo: null, content, files: [] },
    });
    const none = { readOfOther: null, missedOfOther: 0 };
    await ann.send(CHAT, say('one'));
    expect(await ben.read(CHAT)).toMatchObject([none]);
    // The second one is kept back.
    await ann.core.chats.seal(words(CHAT));
    const third = await ann.send(CHAT, say('three'));
    await ben.send(CHAT, say('I have read one'));
    await ben.read(CHAT);
    // His own text is the last one he has read, and not the last one of hers.
    await ben.send(CHAT, say('and three'));
    const all = { readOfOther: { message: third.message, mark: third.mark }, missedOfOther: 1 };
    expect((await ann.read(CHAT)).at(-1)).toMatchObject(all);

    // Another chat of the two that takes the place of this one goes on from there.
    const next = newId();
    const [one] = (await ann.core.packages.make(1, false, NOW)).packages;
    const { prepared } = await ben.begin({
      chat: next,
      kind: 'dm',
      period: 1,
      roster: TWO,
      packages: [{ ...ann.core.device, package: one?.package ?? new Uint8Array() }],
      previousPlace: null,
      isAccepted: true,
      now: NOW,
    });
    ben.keep((await ben.core.chats.follows(next, CHAT, NOW)).writes);
    await ben.taken(next);
    ben.keep((await ben.core.chats.follows(next, CHAT, NOW)).writes);
    const joined = await ann.core.chats.join({
      ...cutFor(prepared.invitation, ann),
      place: 1,
      expected: { chat: next, kind: 'dm', period: 1, people: null },
      now: NOW,
    });
    ann.keep(joined.writes);
    await saysYes(ann.core, next);
    const envelope = async (place: number) => {
      const { message, envelope: bytes } = await ben.core.chats.seal(words(next));
      return { chat: next, period: 1, place, kind: 'text' as const, message, bytes };
    };
    const first = await envelope(2);
    const { item } = await ann.core.chats.open(first, NOW);
    const authorRead = { place: 0, message: expect.any(String) as string };
    expect(item).toMatchObject({ ...all, authorRead });
    // Once something was read there, it goes by that.
    await ben.core.chats.open(first, NOW);
    await ben.core.chats.follows(next, CHAT, NOW);
    const second = await ann.core.chats.open(await envelope(3), NOW);
    expect(second.item).toMatchObject({ ...all, authorRead: { place: 2 } });
    for (const [chat, previous, code] of [
      [next, next, 'binding_mismatch'],
      [next, newId(), 'chat_not_open'],
      [newId(), CHAT, 'chat_not_open'],
    ] as const) {
      const wrong = ben.core.chats.follows(chat, previous, NOW);
      await expect(wrong).rejects.toMatchObject({ code });
    }
  });

  it('a period follows the one before and never goes back to an older list', async () => {
    const { ann, ben } = await pair();
    const start = (period: number, people = TWO as readonly { account: Uuid; role: 'member' }[]) =>
      ann.begin({
        chat: CHAT,
        kind: 'dm',
        period,
        roster: people,
        packages: [],
        previousPlace: 1,
        now: NOW,
      });
    await expect(start(1)).rejects.toMatchObject({ code: 'wrong_period' });
    await expect(start(3)).rejects.toMatchObject({ code: 'wrong_period' });
    const other = [TWO[0], { account: CAT, role: 'member' as const }];
    await expect(start(2, other)).rejects.toMatchObject({ code: 'binding_mismatch' });

    // A period of an older list of Ann's: what a lost device of hers could begin.
    const begin = async (by: Device, period: number) => {
      const made = await ben.core.packages.make(1, false, NOW);
      const { prepared } = await by.begin({
        chat: CHAT,
        kind: 'dm',
        period,
        roster: TWO,
        packages: [{ ...ben.core.device, package: made.packages[0]?.package ?? new Uint8Array() }],
        previousPlace: period - 1,
        now: NOW,
      });
      await by.taken(CHAT);
      return {
        ...cutFor(prepared.invitation, ben),
        place: period,
        expected: { chat: CHAT, kind: 'dm' as const, period, people: [ANN, BEN] },
        now: NOW,
      };
    };
    const late = await begin(ann, 2);
    await ann.publish((await addPasskey(ann.core, 1, NOW)).entry);
    await ben.learn(ANN);
    const newer = await begin(ann, 3);
    await expect(ben.core.chats.join(newer)).rejects.toMatchObject({ code: 'wrong_period' });
    // It was true when it was begun, and nothing in this chat goes back by it.
    await ben.core.chats.join(late);
    await ben.core.chats.join(newer);
    expect((await ben.core.chats.status(CHAT, NOW)).period).toBe(3);
  });

  it('in a group a text of somebody whose list is not here yet waits for that list', async () => {
    const { ben, cat, group } = await three();
    // And nothing goes out to somebody nobody here has heard of.
    expect(await ben.core.chats.status(group, NOW)).toMatchObject({
      state: 'held',
      waitsFor: [{ reason: 'lists_missing', account: CAT }],
      unchecked: [CAT],
      needed: null,
    });
    await expect(ben.send(group, say('who is that?'))).rejects.toMatchObject({ code: 'held' });
    await cat.learn(BEN);
    await cat.send(group, say('hello all'));
    await expect(ben.read(group)).rejects.toMatchObject({ code: 'list_older' });
    await ben.learn(CAT);
    const items = await ben.read(group);
    expect(bodies(items)).toEqual(['hello all']);
    expect(items).toMatchObject([{ isFormer: false }]);
    expect((await ben.core.chats.status(group, NOW)).state).toBe('active');
  });

  it('takes no period of a group whose people do not follow, unless the person says yes to them', async () => {
    const { ann, ben, group } = await three();
    await ann.learn(CAT);
    const begin = async (roles: readonly Role[], period: number) => {
      const [one] = (await ben.core.packages.make(1, false, NOW)).packages;
      const accounts = [ANN, BEN, CAT];
      await ann.core.chats.forget(group);
      const { prepared } = await ann.begin({
        chat: group,
        kind: 'group',
        period,
        roster: roles.map((role, at) => ({ account: accounts[at] ?? CAT, role, since: 1 })),
        packages: [{ ...ben.core.device, package: one?.package ?? new Uint8Array() }],
        previousPlace: period,
        isAccepted: true,
        invites: [BEN, CAT],
        rolesGiven: roles.map((role, at) => ({ account: accounts[at] ?? CAT, role })),
        now: NOW,
      });
      const expected = { chat: group, kind: 'group', period, people: null } as const;
      const cut = cutFor(prepared.invitation, ben);
      return () => ben.core.chats.join({ ...cut, place: period + 1, expected, now: NOW });
    };
    const taken = await begin(['owner', 'admin', 'member'], 2);
    await expect(taken()).rejects.toMatchObject({ code: 'roster_differs' });
    const { offered } = await ben.core.chats.status(group, NOW);
    expect(offered).toMatchObject({
      period: 2,
      by: ANN,
      changes: [{ account: BEN, role: 'admin' }],
      isBehind: false,
      fallsBack: [],
      leadsAsOffered: ANN,
      leadsByKeys: ANN,
    });
    const hash = offered?.hash ?? '';
    // The group itself was never broken. The yes counts all the same, for what is shown and nothing else.
    const wrong = ben.core.chats.askAgain(group, NOW, hash.split('').toReversed().join(''));
    await expect(wrong).rejects.toMatchObject({ code: 'held' });
    ben.keep((await ben.core.chats.askAgain(group, NOW, hash)).writes);
    // Another one comes instead: the yes was not for that.
    const other = await begin(['member', 'owner', 'member'], 3);
    await expect(other()).rejects.toMatchObject({ code: 'roster_differs' });
    const { status } = await taken();
    expect(status.period).toBe(2);
    expect((await ben.core.chats.status(group, NOW)).offered).toBeNull();
  });

  it('holds an own start against the roster it knows, and forgets one the server refused', async () => {
    const { ann, ben, cat, group } = await three();
    await ann.taken(group);
    await ben.learn(CAT);
    const start = (one: Device, roster: StartInput['roster'], period = 2) =>
      one.begin({
        chat: group,
        kind: 'group',
        period,
        roster,
        packages: [],
        previousPlace: period - 1,
        isAccepted: true,
        now: NOW,
      });
    // The server says that Ben is the owner and Ann is gone.
    const taken = start(ben, [
      { account: BEN, role: 'owner', since: 2 },
      { account: CAT, role: 'member', since: 1 },
    ]);
    await expect(taken).rejects.toMatchObject({ code: 'list_older' });
    const bens = await ben.core.chats.status(group, NOW);
    expect(bens.offered).toMatchObject({ by: BEN, leadsAsOffered: BEN, leadsByKeys: ANN });
    expect(bens).toMatchObject({ state: 'active', period: 1 });
    // An owner may give a role, and her device gives none by itself. Wrong numbers are not read at all.
    await ann.learn(CAT);
    const roster = (cats: Role) => [
      { account: ANN, role: 'owner' as const, since: 7 },
      { account: BEN, role: 'member' as const, since: 9 },
      { account: CAT, role: cats, since: 3 },
    ];
    await expect(start(ann, roster('admin'))).rejects.toMatchObject({ code: 'roster_differs' });
    const { offered } = await ann.core.chats.status(group, NOW);
    expect(offered?.changes).toEqual([{ account: CAT, role: 'admin' }]);
    await start(ann, roster('member'));
    const begun = await ann.core.chats.status(group, NOW);
    expect(begun.state).toBe('starting');
    expect(begun.binding.roster.map(({ since }) => since)).toEqual([1, 1, 1]);
    await ann.refused(group);
    expect(await ann.core.chats.status(group, NOW)).toMatchObject({ state: 'active', period: 1 });
    await ann.send(group, say('as before'));
    expect(bodies(await ben.read(group))).toEqual(['as before']);
    // What nobody had begun is gone with its first start.
    const other = newId();
    await cat.begin({
      chat: other,
      kind: 'group',
      period: 1,
      roster: [{ account: CAT, role: 'owner', since: 4_294_967_295 }],
      packages: [],
      previousPlace: null,
      now: NOW,
    });
    const [first] = (await cat.core.chats.status(other, NOW)).binding.roster;
    expect(first?.since).toBe(1);
    await cat.refused(other);
    await expect(cat.core.chats.status(other, NOW)).rejects.toMatchObject({
      code: 'chat_not_open',
    });
  });

  it('reads on only once its own start is answered, and loses no number by a refusal', async () => {
    const { server, ann, ben, group } = await three();
    await ann.taken(group);
    await ann.learn(CAT);
    const begin = (previousPlace: number, since: number, one = ann) =>
      one.begin({
        chat: group,
        kind: 'group',
        period: 2,
        roster: [
          { account: ANN, role: 'owner', since },
          { account: BEN, role: 'member', since },
          { account: CAT, role: 'member', since },
        ],
        packages: [],
        previousPlace,
        isAccepted: true,
        invites: [ANN, BEN, CAT],
        rolesGiven: [{ account: ANN, role: 'owner' }],
        now: NOW,
      });
    await begin(1, 1);
    const pending = { code: 'change_pending' };
    server.begin(group);
    const envelope = server.add(group, 'text', new Uint8Array(9), newId());
    await expect(ann.core.chats.open(envelope, NOW)).rejects.toMatchObject(pending);
    const page = await ann.core.chats.openPage([envelope], NOW);
    expect(page).toMatchObject({ items: [], stopped: 'change_pending' });
    for (const isLost of [true, false]) {
      await expect(ann.core.chats.skip(group, 3, isLost, NOW)).rejects.toMatchObject(pending);
    }
    expect(await ann.core.chats.status(group, NOW)).toMatchObject({ state: 'starting', place: 2 });
    // The server says no, and may have given the text to the others all the same.
    const seal = {
      chat: group,
      message: newId(),
      time: NOW,
      replyTo: null,
      content: say('in the new period'),
      files: [],
    };
    const first = await ann.core.chats.seal(seal);
    // Nor does one more start in the place of the first.
    await begin(1, 1);
    expect((await ann.core.chats.seal(seal)).mark).toEqual(first.mark);
    await ann.refused(group);
    const again = await ann.core.chats.seal(seal);
    expect(again.mark).toEqual(first.mark);
    const queue = new Server();
    queue.begin(group);
    const { place, bytes, message } = queue.add(group, 'text', again.envelope, again.message);
    const opened = { chat: group, period: 1, place, kind: 'text' as const, message, bytes };
    expect((await ben.core.chats.open(opened, NOW)).item).toMatchObject({
      type: 'text',
      missingBefore: 0,
    });

    // Without a roster the server's numbers count, but none is a million above the place of the start.
    for (const core of [ann, ben]) core.keep((await core.core.chats.forget(group)).writes);
    await expect(begin(1, 1_000_003)).rejects.toMatchObject({ code: 'change_refused' });
    await begin(1, 1_000_002);
  });

  it('goes by an answer only for what it made last', async () => {
    const { server, ann, ben, group } = await three();
    await ann.taken(group);
    await ann.learn(CAT);
    const none = { chat: group, add: [], remove: [], roster: [], now: NOW };
    const first = (await ann.core.chats.change(none)).prepared;
    await ann.core.chats.dropped(group, first.attempt);
    const second = (await ann.core.chats.change(none)).prepared;
    ann.keep((await ann.core.chats.dropped(group, first.attempt)).writes);
    server.add(group, 'change', second.change);
    expect((await ann.read(group)).at(-1)).toMatchObject({ type: 'change', isOwn: true });

    const begin = () =>
      ann.begin({
        chat: group,
        kind: 'group',
        period: 2,
        roster: [ANN, BEN, CAT].map((account) => ({
          account,
          role: account === ANN ? 'owner' : 'member',
        })),
        packages: [],
        previousPlace: 2,
        now: NOW,
      });
    const { prepared } = await begin();
    await ann.refused(group);
    await begin();
    const late = await ann.core.chats.started(group, prepared.attempt, NOW);
    expect(late.status.state).toBe('starting');
    await ann.core.chats.dropped(group, prepared.attempt);
    expect((await ann.taken(group)).status).toMatchObject({ state: 'active', period: 2 });
    await ann.refused(group);
    expect((await ann.core.chats.status(group, NOW)).period).toBe(2);
    await ben.read(group);
  });

  it('reads whoever has forgotten the group and was taken in again', async () => {
    const { server, ann, ben, cat, group } = await three();
    await ann.taken(group);
    await ann.learn(CAT);
    await ben.learn(CAT);
    await cat.learn(BEN);
    for (const words of ['one', 'two', 'three']) await cat.send(group, say(words));
    for (const one of [ann, ben]) await one.read(group);
    cat.keep((await cat.core.chats.forget(group)).writes);
    const [mine] = (await cat.core.packages.make(1, false, NOW)).packages;
    const { prepared } = await ann.core.chats.change({
      chat: group,
      add: [{ ...cat.core.device, package: mine?.package ?? new Uint8Array() }],
      remove: [cat.core.device].map(({ account, device: id }) => ({ account, device: id })),
      roster: [],
      now: NOW,
    });
    const { place } = server.add(group, 'change', prepared.change);
    for (const one of [ann, ben]) await one.read(group);
    const expected = { chat: group, kind: 'group' as const, period: 1, people: null };
    const back = { ...cutFor(prepared.invitation, cat), place, expected, now: NOW };
    cat.keep((await cat.core.chats.join(back)).writes);
    cat.keep((await saysYes(cat.core, group)).writes);
    for (const words of ['four', 'five']) await cat.send(group, say(words));
    const items = await ben.read(group);
    expect(bodies(items)).toEqual(['four', 'five']);
    for (const item of items) expect(item).toMatchObject({ missingBefore: 0 });
    // To whom those two were not given they are missing, as before.
    await cat.send(group, say('six'));
    ann.keep((await ann.core.chats.skip(group, place + 2, false, NOW)).writes);
    expect((await ann.read(group)).at(-1)).toMatchObject({ missingBefore: 2 });
  });

  it.each([false, true])(
    'waits for no list that somebody made up, her phone in it: %s',
    async (isIn) => {
      const { server, ann, ben, cat, group } = await three();
      await ann.taken(group);
      const known = server.entries.get(CAT) ?? [];
      await cat.publish((await addPasskey(cat.core, 1, NOW)).entry);
      await ann.learn(CAT);
      // To everybody else it is as if that entry had never been.
      const whole = server.entries.get(CAT) ?? [];
      server.entries.set(CAT, known);
      const begin = async (by: Device, to: Device, period: number, others: Device[] = []) => {
        const packages = [];
        for (const { core } of [to, ...others]) {
          const [one] = (await core.packages.make(1, false, NOW)).packages;
          packages.push({ ...core.device, package: one?.package ?? new Uint8Array() });
        }
        const { prepared } = await by.begin({
          chat: group,
          kind: 'group',
          period,
          roster: [
            { account: ANN, role: 'owner' },
            { account: BEN, role: 'member' },
            { account: CAT, role: 'member' },
          ],
          packages,
          previousPlace: period - 1,
          now: NOW,
        });
        return to.core.chats.join({
          ...cutFor(prepared.invitation, to),
          place: period,
          expected: { chat: group, kind: 'group', period, people: null },
          now: NOW,
        });
      };
      const { status } = await begin(ann, ben, 2, isIn ? [cat] : []);
      expect(status).toMatchObject({ state: 'held', waitsFor: [{ reason: 'lists_missing' }] });
      await ben.learn(CAT);
      const beyond = await ben.core.chats.status(group, NOW);
      expect(beyond).toMatchObject({ state: 'broken', waitsFor: [], unchecked: [CAT] });
      await expect(ben.send(group, say('hello?'))).rejects.toMatchObject({ code: 'list_older' });
      // What is true goes behind that. He is asked, and it is his way out.
      await ann.taken(group);
      const start = begin(ben, ann, 3);
      await expect(start).rejects.toMatchObject({ code: 'roster_differs' });
      const { offered } = await ben.core.chats.status(group, NOW);
      // He has missed no change: Cat's list falls back. Her phone comes in with it, unless it was in the group.
      // He is asked either way.
      const fallsBack = [{ account: CAT, from: 2, to: 1, devices: isIn ? [] : [refOf(cat)] }];
      expect(offered).toMatchObject({ by: BEN, isBehind: false, changes: [], fallsBack });
      // The server had only kept it back: then all is well.
      server.entries.set(CAT, whole);
      await ben.learn(CAT);
      expect((await ben.core.chats.status(group, NOW)).state).toBe('active');
    },
  );

  it('leaves whoever only wants to leave and is in the room out of what is due', async () => {
    const { ann, ben, group } = await three();
    await ann.taken(group);
    await ben.learn(CAT);
    await ann.send(group, { t: 'leave' });
    await ben.read(group);
    const status = (room?: Uuid[]) => ben.core.chats.status(group, NOW, room);
    expect(await status([ANN, BEN, CAT])).toMatchObject({ needed: null, wantToLeave: [ANN] });
    expect((await status([BEN, CAT])).needed).toMatchObject({
      remove: [{ account: ANN }],
      roster: [
        { account: BEN, role: 'owner' },
        { account: ANN, role: null },
      ],
    });
    expect((await status()).needed).toEqual((await status([BEN, CAT])).needed);
  });

  it('nobody is in a group before their own yes, and no word of others is one', async () => {
    const { ann, ben, cat, group, server } = await three();
    await ann.taken(group);
    await ann.learn(CAT);
    await cat.learn(BEN);
    const isAsked = async () => {
      expect((await cat.core.chats.status(group, NOW)).state).toBe('request');
      const change = { chat: group, add: [], remove: [], roster: [], now: NOW };
      await expect(cat.core.chats.change(change)).rejects.toMatchObject({ code: 'held' });
      await expect(cat.send(group, say('not yet'))).rejects.toMatchObject({ code: 'held' });
    };
    const start = (one: Device, period: number, isAccepted: boolean) =>
      one.begin({
        chat: group,
        kind: 'group',
        period,
        roster: [{ account: one.core.device.account, role: 'owner' }],
        packages: [],
        previousPlace: 9,
        isAccepted,
        now: NOW,
      });
    let place = 1;
    /** Ann takes the device of Cat out and in again. `role`: the person as well. */
    const putIn = async (role: Role | null) => {
      const { account, device: id } = cat.core.device;
      const [one] = (await cat.core.packages.make(1, false, NOW)).packages;
      const change = async (input: Partial<ChangeInput>) => {
        const none = { chat: group, add: [], remove: [], roster: [], now: NOW };
        const all = { ...none, invites: [CAT], ...input };
        const made = await ann.core.chats.change(all);
        ann.keep(made.writes);
        ({ place } = server.add(group, 'change', made.prepared.change));
        await ann.read(group);
        return made.prepared.invitation;
      };
      const add = [{ account, device: id, package: one?.package ?? new Uint8Array() }];
      const remove = [{ account, device: id }];
      if (role !== null) await change({ remove, roster: [{ account, role: null }] });
      const invitation = await change(
        role === null ? { add, remove } : { add, roster: [{ account, role }] },
      );
      const expected = { chat: group, kind: 'group', period: 1, people: null } as const;
      return () => cat.core.chats.join({ ...cutFor(invitation, cat), place, expected, now: NOW });
    };

    // A no: the group is forgotten. Whoever puts her in again asks again, and a start is no way around.
    cat.keep((await cat.core.chats.forget(group)).writes);
    await expect(start(cat, 2, false)).rejects.toMatchObject({ code: 'held' });
    const again = await putIn(null);
    cat.keep((await again()).writes);
    await isAsked();
    await expect(start(cat, 2, true)).rejects.toMatchObject({ code: 'held' });
    // Whoever begins alone gives the roster beside the start.
    const alone = (await start(await first(server, newId()), 1, false)).prepared;
    expect(readFake(alone.roster ?? new Uint8Array()).people).toMatchObject([{ since: 1 }]);
    // A role from the owner is no yes, nor is a loss.
    const roster = [{ account: CAT, role: 'admin' as const }];
    const made = await ann.core.chats.change({
      chat: group,
      add: [],
      remove: [],
      roster,
      rolesGiven: roster,
      now: NOW,
    });
    ann.keep(made.writes);
    server.add(group, 'change', made.prepared.change);
    await ann.read(group);
    await cat.read(group);
    await isAsked();
    cat.keep((await cat.core.chats.skip(group, place + 2, true, NOW)).writes);
    const back = await putIn(null);
    cat.keep((await back()).writes);
    await isAsked();
    // Her yes lasts while her device reads on, and not through being out. After a loss it cannot tell: her
    // number is not the first one, and whoever comes again can get the same.
    cat.keep((await saysYes(cat.core, group)).writes);
    const further = await putIn(null);
    await cat.read(group);
    cat.keep((await further()).writes);
    expect((await cat.core.chats.status(group, NOW)).state).toBe('active');
    cat.keep((await cat.core.chats.skip(group, place + 1, true, NOW)).writes);
    cat.keep((await (await putIn(null))()).writes);
    await isAsked();
    cat.keep((await saysYes(cat.core, group)).writes);
    const anew = await putIn('member');
    await cat.read(group);
    cat.keep((await anew()).writes);
    await isAsked();
    // A yes to that one counts no more once she was taken out and put in again, in the same period.
    const { request: shown, letInBy } = await cat.core.chats.status(group, NOW);
    // Whose device let hers in stands there as long as the question does.
    expect(letInBy).toEqual(refOf(ann));
    expect(shown).toMatchObject({ period: 1, place, moment: expect.any(String) as string });
    const other = await putIn('member');
    await cat.read(group);
    cat.keep((await other()).writes);
    for (const late of [shown, null]) {
      const yes = cat.core.chats.acceptRequest(group, late, NOW);
      await expect(yes).rejects.toMatchObject({ code: 'request_changed' });
    }
    await isAsked();
    const { status } = await saysYes(cat.core, group);
    expect(status).toMatchObject({ state: 'active', request: null, letInBy: null });
    // Her device is out and has read it. That she was taken out and put in again after that, under the same
    // number, is hidden by no false place: the epoch of the group says it.
    await putIn(null);
    await cat.read(group);
    const read = place;
    const last = await putIn('member');
    place = read + 1;
    cat.keep((await last()).writes);
    await isAsked();
    await expect(
      cat.core.chats.acceptRequest(group, status.said ?? null, NOW),
    ).rejects.toMatchObject({ code: 'request_changed' });
    // Places that go on far above tell of a server that was set back: a change may be lost.
    cat.keep((await saysYes(cat.core, group)).writes);
    const after = await putIn(null);
    await cat.read(group);
    place += 18_000_000_000;
    cat.keep((await after()).writes);
    await isAsked();
    expect((await ben.core.chats.status(group, NOW)).state).not.toBe('request');
  });

  it('takes a yes only to the invitation it was said to, on whichever own device', async () => {
    const { server, ann, group } = await three();
    await ann.taken(group);
    const phone = await first(server, newId());
    const { account } = phone.core.device;
    await phone.learn(ANN);
    await phone.learn(BEN);
    await phone.learn(CAT);
    const own = async (): Promise<Device> => {
      const made = await device(server, account);
      const entries = server.entries.get(account) ?? [];
      const code = await made.core.link.show(NOW, entries);
      const { request } = await phone.core.link.read(code.text, code.offer, NOW);
      const approval = await phone.core.link.approve(request, NOW);
      phone.keep(approval.writes);
      await phone.publish(approval.entry);
      const { place } = server.add(account, 'change', approval.ownChange.change);
      await phone.read(account);
      const expected = { chat: account, kind: 'own', period: 1, people: [account] } as const;
      const join = { ...cutFor(approval.ownChange.invitation, made), place, expected };
      const all = server.entries.get(account) ?? [];
      const done = await made.core.link.finish(
        { entries: all, answer: approval.answer, join },
        NOW,
      );
      made.keep(done.writes);
      await phone.send(account, { t: 'own_summary', contacts: 0, chats: 0 });
      await phone.read(account);
      await made.read(account);
      for (const of of [ANN, BEN, CAT]) await made.learn(of);
      return made;
    };
    const [tablet, laptop] = [await own(), await own()];
    await tablet.learn(account);
    await ann.learn(account);
    const comes = async (one: Device, role: 'member' | null) => {
      const made = (await one.core.packages.make(1, false, NOW)).packages[0];
      const change = await ann.core.chats.change({
        chat: group,
        add: [{ ...refOf(one), package: made?.package ?? new Uint8Array() }],
        remove: [],
        roster: role === null ? [] : [{ account, role }],
        invites: [account],
        now: NOW,
      });
      ann.keep(change.writes);
      const { place } = server.add(group, 'change', change.prepared.change);
      await ann.read(group);
      const expected = { chat: group, kind: 'group', period: 1, people: null } as const;
      const invitation = cutFor(change.prepared.invitation, one);
      one.keep((await one.core.chats.join({ ...invitation, place, expected, now: NOW })).writes);
      return (await one.core.chats.status(group, NOW)).request;
    };
    const hears = (one: Device, said: ChatRequest | null | undefined) =>
      one.core.chats.acceptRequest(group, said ?? null, NOW);
    const isOther = { code: 'request_changed' };

    const shown = await comes(phone, 'member');
    await comes(tablet, null);
    await comes(laptop, null);
    await phone.read(group);
    expect((await phone.core.chats.status(group, NOW)).said).toBeNull();
    const { status } = await hears(phone, shown);
    expect(status).toMatchObject({ state: 'active', request: null });
    for (const one of [tablet, laptop])
      await expect(hears(one, shown)).rejects.toMatchObject(isOther);
    await hears(laptop, status.said);
    // The tablet has to read first that the laptop came in.
    await expect(hears(tablet, status.said)).rejects.toMatchObject(isOther);
    await tablet.read(group);
    expect((await hears(tablet, status.said)).status.state).toBe('active');

    // The server goes back behind a change that took the person out and in: the same place and number.
    const all = [phone, tablet, laptop];
    const out = await ann.core.chats.change({
      chat: group,
      add: [],
      remove: all.map(refOf),
      roster: [{ account, role: null }],
      now: NOW,
    });
    ann.keep(out.writes);
    const { place } = server.add(group, 'change', out.prepared.change);
    await ann.read(group);
    phone.keep((await phone.core.chats.skip(group, place, true, NOW)).writes);
    const anew = await comes(phone, 'member');
    expect(anew).toMatchObject({ place: place + 1, moment: expect.any(String) as string });
    await expect(hears(phone, status.said)).rejects.toMatchObject(isOther);
    await tablet.read(group);
    expect((await tablet.core.chats.status(group, NOW)).said ?? null).toBeNull();
    await hears(phone, anew);
  });

  it('lets nobody new into a group whom its own person did not name', async () => {
    const { ann, ben, group } = await three();
    await ann.taken(group);
    const dan = await first(ann.server, newId());
    const { account } = dan.core.device;
    await ann.learn(account);
    await ben.learn(account);
    const change = (role: Role, invites?: Uuid[]) => ({
      chat: group,
      add: [],
      remove: [],
      roster: [{ account, role }],
      ...(invites === undefined ? {} : { invites }),
      now: NOW,
    });
    for (const role of ['invited', 'member'] as const) {
      for (const invites of [undefined, [CAT]]) {
        const refused = ann.core.chats.change(change(role, invites));
        await expect(refused).rejects.toMatchObject({ code: 'not_invited' });
      }
    }
    const made = await ann.core.chats.change(change('invited', [account]));
    ann.server.add(group, 'change', made.prepared.change);
    await ben.read(group);
    // Invited in the roster, they are no stranger: a plain member brings them in.
    const known = (await ben.core.chats.status(group, NOW)).binding.roster;
    expect(known.find((one) => one.account === account)?.role).toBe('invited');
    await ben.core.chats.change(change('member'));

    const start = (invites: Uuid[]) =>
      dan.begin({
        chat: newId(),
        kind: 'group',
        period: 1,
        roster: [
          { account, role: 'owner' },
          { account: ANN, role: 'invited' },
        ],
        packages: [],
        previousPlace: null,
        invites,
        now: NOW,
      });
    await expect(start([])).rejects.toMatchObject({ code: 'not_invited' });
    await start([ANN]);
  });

  it('gives nobody a role that its own person did not give', async () => {
    const { ann, ben, group } = await three();
    await ann.taken(group);
    const roster = [
      { account: ANN, role: 'admin' as const },
      { account: BEN, role: 'owner' as const },
    ];
    const change = (rolesGiven?: typeof roster) => {
      const none = { chat: group, add: [], remove: [], now: NOW };
      return ann.core.chats.change({ ...none, roster, ...(rolesGiven && { rolesGiven }) });
    };
    const notGiven = async () => (await ann.core.chats.status(group, NOW)).notGiven;
    await expect(change()).rejects.toMatchObject({ code: 'role_not_given' });
    expect(await notGiven()).toEqual(roster);
    // To hand the group over she names who follows her, and what she is from then on.
    await expect(change(roster.slice(1))).rejects.toMatchObject({ code: 'role_not_given' });
    expect(await notGiven()).toEqual(roster.slice(0, 1));
    const made = await change(roster);
    expect(await notGiven()).toEqual([]);
    ann.server.add(group, 'change', made.prepared.change);
    await ben.read(group);
    const after = (await ben.core.chats.status(group, NOW)).binding.roster;
    expect(after.find((one) => one.account === BEN)?.role).toBe('owner');
  });

  it('names a text by a mark that no other text has, whoever writes it', async () => {
    const { ann, ben, cat, group } = await three();
    await ann.taken(group);
    await ben.learn(CAT);
    await cat.learn(BEN);
    const seal = (one: Device, message: Uuid, content: ProtectedContent, reply = {}) =>
      one.core.chats.seal({
        ...{ chat: group, message, time: NOW, replyTo: null, content, files: [] },
        ...reply,
      });
    const read = async (one: Device) => {
      const items = await one.read(group);
      return items.flatMap((item) => (item.type === 'text' ? [item] : []));
    };
    const [same, other] = [newId(), newId()];
    const anns = await seal(ann, same, say('At five?'));
    // Sealed again after the server refused it: the same text, whatever refers to it already.
    ann.keep((await ann.core.chats.unsent(group, same)).writes);
    const again = await seal(ann, same, say('At five?'));
    expect(again.mark).toBe(anns.mark);
    ann.server.add(group, 'text', again.envelope, same);
    const [first] = await read(ben);
    expect(first).toMatchObject({ mark: anns.mark, replyMark: null });

    const reply = { replyTo: same, replyMark: anns.mark };
    const answer = await seal(ben, other, say('Yes'), reply);
    ann.server.add(group, 'text', answer.envelope, other);
    const [, second] = await read(cat);
    expect(second).toMatchObject({ mark: answer.mark, ...reply });
    // The very words of Ann under the id of hers, by somebody else.
    expect((await seal(cat, same, say('At five?'))).mark).not.toBe(anns.mark);

    // An id alone names nothing in a group.
    const remove = { t: 'remove', message: same } as const;
    for (const refused of [
      seal(ann, newId(), say('to whom?'), { replyTo: same }),
      seal(ann, newId(), say('to whom?'), { replyMark: anns.mark }),
      seal(ann, newId(), remove),
    ]) {
      await expect(refused).rejects.toMatchObject({ code: 'malformed' });
    }
    await seal(ann, newId(), { ...remove, mark: anns.mark });
  });

  it('leaves a package out that brings nobody in, and names it', async () => {
    const { ann, ben, cat, group } = await three();
    await ben.learn(CAT);
    await ann.taken(group);
    const packageOf = async (one: Device, now: number) => {
      const made = await one.core.packages.make(1, false, now);
      return { ...one.core.device, package: made.packages[0]?.package ?? new Uint8Array() };
    };
    const bad = await packageOf(cat, NOW - 100 * 86_400);
    const again = [ben.core.device, cat.core.device].map(({ account, device: id }) => ({
      account,
      device: id,
    }));
    const change = { chat: group, roster: [], now: NOW };
    await expect(
      ann.core.chats.change({ ...change, add: [bad], remove: again.slice(1) }),
    ).rejects.toMatchObject({ code: 'clock_wrong' });
    const good = await packageOf(ben, NOW);
    const { prepared } = await ann.core.chats.change({
      ...change,
      add: [bad, good],
      remove: again,
    });
    expect(prepared.unusable).toEqual([{ ...again[1], error: 'clock_wrong' }]);
    expect(prepared.removed).toEqual(again.slice(0, 1));
    expect(prepared.invitation?.devices.map(({ account }) => account)).toEqual([BEN]);
  });

  it('gives the roster beside a change of roles, and only there', async () => {
    const { ann, group } = await three();
    await ann.taken(group);
    const change = { chat: group, add: [], remove: [], now: NOW };
    const renewal = await ann.core.chats.change({ ...change, roster: [] });
    expect(renewal.prepared).toMatchObject({ roster: null, isRenewal: true });
    const { attempt } = renewal.prepared;
    ann.keep((await ann.core.chats.dropped(group, attempt)).writes);
    const roles = [BEN, CAT].map((account) => ({ account, role: 'admin' as const }));
    const { prepared } = await ann.core.chats.change({
      ...change,
      roster: roles,
      rolesGiven: roles,
    });
    expect(readFake(prepared.roster ?? new Uint8Array()).people).toMatchObject([
      { account: ANN, role: 'owner', since: 1 },
      { account: BEN, role: 'admin', since: 2 },
      { account: CAT, role: 'admin', since: 2 },
    ]);
  });

  it('somebody who says they leave and stays silences nobody, and is shown no more', async () => {
    const { ann, ben, cat, group } = await three();
    const phone = { account: CAT, device: cat.core.device.device };
    await ann.taken(group);
    await ann.learn(CAT);
    await ben.learn(CAT);
    await cat.learn(BEN);
    await cat.send(group, { t: 'leave' });
    await cat.send(group, say('I am still here'));
    const items = await ann.read(group);
    expect(bodies(items)).toEqual(['leave']);
    expect(items.at(-1)).toMatchObject({
      type: 'unreadable',
      error: 'wants_to_leave',
      from: phone,
    });
    await cat.read(group);
    await expect(cat.send(group, say('and here'))).rejects.toMatchObject({ code: 'held' });
    // It stays due for as long as nobody can carry it out, and texts go on.
    await ben.read(group);
    for (const words of ['one', 'two']) {
      expect(await ann.core.chats.status(group, NOW)).toMatchObject({
        state: 'active',
        isChangeNeeded: true,
        needed: { remove: [phone], roster: [{ account: CAT, role: null }] },
      });
      await ann.send(group, say(words));
      expect(bodies(await ben.read(group))).toEqual([words]);
      await ann.read(group);
    }
  });

  it('whoever follows an owner who leaves takes a stopped account out with the change after', async () => {
    const { ann, ben, group, server } = await three();
    await ben.learn(CAT);
    await ann.send(group, { t: 'leave' });
    await ben.read(group);
    const stopped = [{ account: CAT, isClosed: false }];
    ben.keep((await ben.core.chats.absent(group, [], NOW, stopped)).writes);
    const change = async (gone: Uuid[]) => {
      const { needed } = await ben.core.chats.status(group, NOW);
      expect(needed?.remove.map(({ account }) => account)).toEqual(gone);
      const { remove = [], roster = [] } = needed ?? {};
      const made = await ben.core.chats.change({ chat: group, add: [], remove, roster, now: NOW });
      ben.keep(made.writes);
      server.add(group, 'change', made.prepared.change);
      await ben.read(group);
    };
    await change([ANN]);
    await change([CAT]);
    const { binding, state } = await ben.core.chats.status(group, NOW);
    expect(binding.roster).toMatchObject([{ account: BEN, role: 'owner' }]);
    expect(state).toBe('active');
  });

  it('whoever is named to follow an owner may have said meanwhile that they leave too', async () => {
    const { ann, ben, cat, group, server } = await three();
    await ben.learn(CAT);
    await cat.learn(BEN);
    await ann.send(group, { t: 'leave' });
    await ben.read(group);
    await cat.read(group);
    const change = async (by: Device) => {
      const { needed } = await by.core.chats.status(group, NOW);
      const { remove = [], roster = [] } = needed ?? {};
      const made = await by.core.chats.change({ chat: group, add: [], remove, roster, now: NOW });
      by.keep(made.writes);
      return made.prepared.change;
    };
    const named = await change(cat);
    await ben.send(group, { t: 'leave' });
    server.add(group, 'change', named);
    for (const one of [ben, cat]) {
      await one.read(group);
      const { binding, state } = await one.core.chats.status(group, NOW);
      expect(state).toBe('active');
      expect(binding.roster.find(({ account }) => account === BEN)?.role).toBe('owner');
    }
    server.add(group, 'change', await change(cat));
    await cat.read(group);
    const { binding } = await cat.core.chats.status(group, NOW);
    expect(binding.roster).toMatchObject([{ account: CAT, role: 'owner' }]);
  });

  it('goes on without a device that left no package, and takes it in once it has', async () => {
    const { ann, ben, server } = await pair();
    const second = await device(server, BEN);
    const code = await second.core.link.show(NOW, server.entries.get(BEN) ?? []);
    const { request } = await ben.core.link.read(code.text, code.offer, NOW);
    await ben.publish((await ben.core.link.approve(request, NOW)).entry);
    await ann.learn(BEN);
    const late = { account: BEN, device: second.core.device.device };
    expect(await ann.core.chats.status(CHAT, NOW)).toMatchObject({ needed: { add: [late] } });
    await ann.core.chats.absent(CHAT, [late], NOW);
    expect(await ann.core.chats.status(CHAT, NOW)).toMatchObject({
      state: 'active',
      needed: null,
      absent: [late],
    });
    await ann.send(CHAT, say('without the new one'));
    await ann.core.chats.absent(CHAT, [], NOW);
    expect(await ann.core.chats.status(CHAT, NOW)).toMatchObject({ needed: { add: [late] } });
  });

  it('proves a device for its own account alone', async () => {
    const { ann } = await pair();
    const input = { value: new Uint8Array(32), account: ANN, session: newId() };
    expect((await ann.core.proveDevice(input)).signature.length).toBeGreaterThan(0);
    await expect(ann.core.proveDevice({ ...input, account: BEN })).rejects.toMatchObject({
      code: 'not_a_member',
    });
  });

  it('refuses what is no envelope, and a chat whose change is unreadable is broken', async () => {
    const { ann, server } = await pair();
    server.add(CHAT, 'text', Uint8Array.from([1, 2, 3]), newId());
    expect(await ann.read(CHAT)).toMatchObject([{ type: 'unreadable', error: 'malformed' }]);
    server.add(CHAT, 'change', Uint8Array.from([255]));
    await ann.read(CHAT);
    expect((await ann.core.chats.status(CHAT, NOW)).state).toBe('broken');
  });

  it('what a later version writes is too new, and the texts after it are read', async () => {
    const { ann, ben } = await pair();
    const later = [
      { t: 'poll', question: 'when' },
      { t: 'shared', body: null, kind: 'campaign', id: newId() },
    ];
    for (const content of later) {
      await ann.send(CHAT, content as unknown as ProtectedContent);
    }
    await ann.send(CHAT, {
      t: 'shared',
      body: null,
      kind: 'user',
      id: newId(),
      title: 'Ann',
      slug: null,
    });
    const from = { account: ANN };
    expect(await ben.read(CHAT)).toMatchObject([
      { type: 'unreadable', error: 'too_new', from },
      { type: 'unreadable', error: 'too_new', from },
      { type: 'text', missingBefore: 0 },
    ]);
  });

  it('the same envelope twice is not read twice', async () => {
    const { ann, ben, server } = await pair();
    const sealed = await ann.send(CHAT, say('once'));
    server.add(CHAT, 'text', sealed.envelope, sealed.message);
    expect(await ben.read(CHAT)).toMatchObject([
      { type: 'text' },
      { type: 'unreadable', error: 'repeated' },
    ]);
  });

  it('a new identity that the log names holds nothing back', async () => {
    const { ann, server } = await pair();
    const { code } = await ann.core.numbers.make(BEN, NOW);
    await ann.core.numbers.confirm(BEN, code, NOW);
    const other = await device(server, BEN);
    const reset = await other.core.lists.reset(NOW + 5);
    server.entries.set(BEN, []);
    await other.publish(reset.entry);
    const { contact } = await ann.learn(BEN);
    expect(contact).toMatchObject({
      identityChangedAt: NOW,
      list: { identity: reset.view.identity },
      compared: { stillTrue: false },
    });
    // The digits of the former identity confirm nothing, although they stood on the screen.
    expect(await ann.core.numbers.confirm(BEN, code, NOW)).toMatchObject({
      matches: false,
      writes: [],
      contact: { compared: { stillTrue: false } },
    });
    // The chat waits for no person, only for the change that brings the new device in.
    expect(await ann.core.chats.status(CHAT, NOW)).toMatchObject({
      state: 'change_needed',
      waitsFor: [],
      needed: {
        add: [other.core.device].map(({ account, device: id }) => ({ account, device: id })),
      },
    });
  });

  describe('the log of keys', () => {
    const DAY = 86_400;
    /** Ben's list as the server of this test shows it, and a proof of what the log names. */
    const told = async () => {
      const { ann, ben, server } = await pair();
      const shown = server.entries.get(BEN) ?? [];
      const learn = async (now: number, proof: LogProof | null, entries = shown) => {
        const learned = await ann.core.lists.learn({
          account: BEN,
          entries,
          proof,
          handle: null,
          now,
        });
        ann.keep(learned.writes);
        return learned;
      };
      /** At any time, with a state of its own. */
      const at = (now: number): LogProof => {
        server.epoch += 1;
        const { type, bytes } = ann.proof(BEN);
        return { ...fakeLogState(server.state, now), type, bytes };
      };
      const says = async () => (await ann.core.lists.contact(BEN, NOW)).log?.says;
      return { ann, ben, server, shown, learn, at, says };
    };

    it('stops nobody for what it did not sign, or not yet', async () => {
      const { ann, server, learn, at, says } = await told();
      const good = at(NOW);
      for (const proof of [
        null,
        { ...good, time: NOW + 1 },
        { ...good, signer: fakeHash('another') },
        ann.proof(ANN),
      ]) {
        const fresh = await device(server, BEN);
        const reset = await fresh.core.lists.reset(NOW + 5);
        const learned = await learn(NOW, proof, [reset.entry]);
        expect(learned).toMatchObject({ isProved: false, contact: { log: { says: 'silent' } } });
        expect((await ann.core.chats.status(CHAT, NOW)).waitsFor).toEqual([]);
      }
      expect(await says()).toBe('silent');
    });

    it('stops a chat of two while it names another list, until both agree', async () => {
      const { ann, ben, shown, learn, at, says } = await told();
      await learn(NOW, at(NOW));
      expect(await says()).toBe('agrees');
      const old = [...shown];
      await ben.publish((await addPasskey(ben.core, 1, NOW)).entry);
      await learn(NOW, at(NOW), old);
      expect(await says()).toBe('differs');
      const held = { state: 'held', waitsFor: [{ reason: 'log_differs', account: BEN }] };
      expect(await ann.core.chats.status(CHAT, NOW)).toMatchObject(held);
      await expect(ann.send(CHAT, say('no'))).rejects.toMatchObject({ code: 'held' });
      // A server that falls silent now has not taken it back.
      await learn(NOW, null, []);
      expect(await says()).toBe('differs');
      ben.keep((await saysYes(ben.core, CHAT)).writes);
      await ben.send(CHAT, say('still read'));
      expect(bodies(await ann.read(CHAT))).toEqual(['still read']);
      await learn(NOW, at(NOW), ben.server.entries.get(BEN));
      expect(await says()).toBe('agrees');
      await ann.send(CHAT, say('on'));
    });

    it('may lack an entry or be silent about one name for a day', async () => {
      const { ann, learn, at, says } = await told();
      const missed = async (now: number) => {
        await ann.core.log.lookup({ type: 'account', account: ANN }, ofAnn(now), now);
        ann.keep((await ann.core.log.missed(BEN, 'list', now)).writes);
      };
      const ofAnn = (now: number): LogProof => {
        at(now);
        return { ...ann.proof(ANN), ...fakeLogState(ann.server.state, now) };
      };
      await learn(NOW, at(NOW));
      for (const hours of [0, 1, 2, 23]) await missed(NOW + hours * 3_600);
      expect(await says()).toBe('silent');
      await missed(NOW + DAY + 1);
      expect(await says()).toBe('silent');
      await missed(NOW + DAY + 4 * 3_600);
      expect(await says()).toBe('differs');
      await learn(NOW + DAY + 4 * 3_600, at(NOW + DAY + 4 * 3_600));
      expect(await says()).toBe('agrees');
    });

    it('keeps a device from signing for an older list at the way back, and is not waited for', async () => {
      const { ben, server, shown } = await told();
      const { copy, entry, passkey: made } = await addPasskey(ben.core, 1, NOW);
      await ben.publish(entry);
      const old = [...(server.entries.get(BEN) ?? [])];
      const given = {
        entries: old,
        passkey: made.sealed,
        copies: [{ version: copy?.version ?? 0, sealed: keyFor(copy, made.device) }],
        fronts: [],
      };
      const agreed = ben.proof(BEN);
      const comes = async (proof: LogProof | null, entries = old) => {
        const { core } = await device(server, BEN);
        return core.recovery.restore(await hold(core, 1, NOW), { ...given, entries, proof }, NOW);
      };
      for (const proof of [null, agreed, { ...agreed, signer: fakeHash('another') }]) {
        expect((await comes(proof)).entry.length).toBeGreaterThan(0);
      }
      await ben.publish((await addPasskey(ben.core, 2, NOW)).entry);
      await expect(comes(ben.proof(BEN))).rejects.toMatchObject({ code: 'list_older' });
      const anew = (await (await device(server, BEN)).core.lists.reset(NOW + 5)).entry;
      server.entries.set(BEN, [anew]);
      await expect(comes(ben.proof(BEN))).rejects.toMatchObject({ code: 'log_behind' });
      expect(shown.length).toBeLessThan(old.length);
      const other = { ...agreed, ...fakeLogState({ epoch: 0, root: fakeHash('two') }, NOW) };
      await expect(comes(other)).rejects.toMatchObject({ code: 'log_split' });
    });

    it('gives false identities by turns one day together', async () => {
      const { server, shown, learn, at, says } = await told();
      for (const day of [0, 1, 2]) {
        const other = await (await device(server, BEN)).core.lists.reset(NOW + day);
        for (const hours of [0, 4, 8, 12, 16, 20]) {
          const now = NOW + day * DAY + hours * 3_600 + 60;
          await learn(now, at(now), [other.entry]);
          expect(await says(), `day ${String(day)}, hour ${String(hours)}`).toBe(
            day === 0 ? 'silent' : 'differs',
          );
        }
        const now = NOW + day * DAY + 23 * 3_600;
        await learn(now, at(now), shown);
        expect(await says()).toBe('agrees');
      }
    });

    it('is not taken back by showing yet another identity', async () => {
      const { ben, server, shown, learn, at, says } = await told();
      await learn(NOW, at(NOW));
      const old = [...shown];
      await ben.publish((await addPasskey(ben.core, 1, NOW)).entry);
      await learn(NOW, at(NOW), old);
      const other = await (await device(server, BEN)).core.lists.reset(NOW + 5);
      await learn(NOW, at(NOW), [other.entry]);
      expect(await says()).toBe('differs');
    });

    it('confirms each handle by itself, and gives false ones one day together', async () => {
      const { ann, server, shown, at } = await told();
      const asks = async (hour: number, name: string, of: Uuid | null) => {
        const now = NOW + hour * 3_600;
        const proof = at(now);
        const handle = name.toLowerCase();
        const value = { type: 'handle', account: of ?? BEN } as const;
        const named = fakeLogProof(
          { type: 'handle', handle },
          [{ value, epoch: 1 }],
          server.state,
          now,
        );
        const given = { handle: name, proof: of === null ? null : named };
        const input = { account: BEN, entries: shown, proof, handle: given, now };
        ann.keep((await ann.core.lists.learn(input)).writes);
        ann.keep((await ann.core.log.missed(BEN, 'handle', now)).writes);
        const { log } = await ann.core.lists.contact(BEN, now);
        return `${log?.says ?? ''} ${String(log?.isHandleOpen)}`;
      };
      expect(await asks(0, 'ben', BEN)).toBe('agrees false');
      expect(await asks(1, 'Ben', null)).toBe('agrees false');
      expect(await asks(2, 'cat', null)).toBe('silent true');
      expect(await asks(14, 'cat', ANN)).toBe('silent true');
      expect(await asks(20, 'ben', BEN)).toBe('agrees false');
      expect(await asks(21, 'dog', null)).toBe('silent true');
      expect(await asks(27, 'cat', null)).toBe('differs true');
      expect(await asks(28, 'ben', BEN)).toBe('agrees false');
    });

    it('confirms whoever begins anew each day', async () => {
      const { server, learn, at, says } = await told();
      for (const day of [0, 1, 2, 3]) {
        const now = NOW + day * DAY;
        const made = await (await device(server, BEN)).core.lists.reset(now);
        await learn(now, at(now), [made.entry]);
        expect(await says()).toBe('silent');
        server.entries.set(BEN, [made.entry]);
        await learn(now + 60, at(now + 60), [made.entry]);
        expect(await says()).toBe('agrees');
      }
    });

    it('says nothing about now with a state from far ahead', async () => {
      const { learn, at } = await told();
      const far = at(NOW + 400 * DAY);
      for (const days of [0, 300, 399]) {
        const learned = await learn(NOW + days * DAY, far);
        expect(learned).toMatchObject({ isProved: false, contact: { log: { agreedAt: NOW } } });
      }
    });

    it('is forgotten with the keys of another log', async () => {
      const { ann, learn, at } = await told();
      const { writes } = await ann.core.log.lookup({ type: 'account', account: BEN }, at(NOW), NOW);
      ann.keep(writes);
      await learn(NOW, at(NOW));
      const reopen = (log: LogKeys) =>
        fakeCores()({
          account: ANN,
          deviceClass: 'ios',
          keep: 'trusted',
          records: [...ann.store].map(([key, value]) => ({ key, value })),
          log,
        });
      const same = await reopen(LOG);
      expect((await same.lists.contact(BEN, NOW)).log?.says).toBe('agrees');
      expect(await same.log.newest()).not.toBeNull();
      const other = { epoch: 0, root: fakeHash('a root of theirs') };
      const core = await reopen(fakeLogKeys(other, new Uint8Array(32).fill(7)));
      expect((await core.lists.contact(BEN, NOW)).log?.says).toBe('silent');
      expect(await core.log.newest()).toBeNull();
      const { writes: kept } = await core.begin(NOW);
      expect(kept.map(({ key }) => key)).toEqual(
        expect.arrayContaining(['device', `contact/${BEN}`]),
      );
    });

    it('takes nobody out of a group in a new period', async () => {
      const { ann, ben, cat, group, server } = await three();
      const packages: StartInput['packages'][number][] = [];
      for (const one of [ben, cat]) {
        const made = await one.core.packages.make(1, false, NOW);
        const bytes = made.packages[0]?.package ?? new Uint8Array();
        packages.push({ ...one.core.device, package: bytes });
      }
      const old = [...(server.entries.get(BEN) ?? [])];
      await ben.publish((await addPasskey(ben.core, 1, NOW)).entry);
      server.epoch += 1;
      const input = { account: BEN, entries: old, proof: ann.proof(BEN), handle: null, now: NOW };
      const { contact } = await ann.core.lists.learn(input);
      expect(contact.log?.says).toBe('differs');
      const begin = (chat: Uuid, period: number, previousPlace: number | null) =>
        ann.begin({
          chat,
          kind: 'group',
          period,
          roster: [
            { account: ANN, role: 'owner' },
            { account: BEN, role: 'member' },
            { account: CAT, role: 'member' },
          ],
          packages,
          previousPlace,
          invites: [BEN, CAT],
          now: NOW,
        });
      const invited = ({ prepared }: Awaited<ReturnType<typeof begin>>) =>
        (prepared.invitation?.devices ?? []).map(({ account }) => account).sort();
      expect(invited(await begin(group, 2, 1))).toEqual([BEN, CAT].sort());
      expect(invited(await begin(newId(), 1, null))).toEqual([CAT]);
    });

    it('is missed by nobody when it is silent for everybody', async () => {
      const { ann, learn, at, says } = await told();
      await learn(NOW, at(NOW));
      for (const hours of [7, 20, 40, 60]) {
        await ann.core.log.missed(BEN, 'list', NOW + hours * 3_600);
      }
      expect(await says()).toBe('agrees');
    });
  });

  it('two entries with one number are fraud, and two roots of one epoch are two logs', async () => {
    const { ann, ben } = await pair();
    const entry = await ann.core.lists.remove(ann.core.device.device, NOW);
    await ann.core.lists.release(entry.entry);
    const twin = await ann.core.lists.remove(ann.core.device.device, NOW + 1);
    const learned = await ben.core.lists.learn({
      account: ANN,
      entries: [entry.entry, twin.entry],
      proof: null,
      handle: null,
      now: NOW,
    });
    expect(learned.contact.state).toBe('fraud');
    await expect(
      ben.core.log.settle(fakeLogState({ epoch: 1, root: fakeHash('another') }, NOW)),
    ).rejects.toMatchObject({ code: 'log_split' });
  });

  it('gives back the own entries after a number, for a server that lost them', async () => {
    const { ann } = await pair();
    const { lists } = ann.core;
    expect(await lists.ownFrom(1)).toEqual([]);
    const [first] = await lists.ownFrom(0);
    const second = (await addPasskey(ann.core, 1, NOW)).entry;
    // What is signed and not yet taken is no part of the list.
    expect(await lists.ownFrom(1)).toEqual([]);
    ann.keep((await lists.accepted(second)).writes);
    expect(await lists.ownFrom(1)).toEqual([second]);
    expect(await lists.ownFrom(0)).toEqual([first, second]);
    for (const after of [2, 3, 4_294_967_295]) expect(await lists.ownFrom(after)).toEqual([]);
    // A server that lost the second one shows the first alone. Nothing is forgotten by that.
    const shown = { account: ANN, proof: null, handle: null, now: NOW };
    await lists.learn({ ...shown, entries: [first ?? new Uint8Array()] });
    expect(await lists.ownFrom(1)).toEqual([second]);
    // Nothing that was given up, and nothing at all of a list there are two of.
    const third = await lists.remove(ann.core.device.device, NOW);
    ann.keep((await lists.release(third.entry)).writes);
    expect(await lists.ownFrom(1)).toEqual([second]);
    const twin = await lists.remove(ann.core.device.device, NOW + 1);
    await lists.learn({ ...shown, entries: [twin.entry, third.entry] });
    expect((await lists.contact(ANN, NOW)).state).toBe('fraud');
    expect(await lists.ownFrom(0)).toEqual([]);
  });

  it('takes no entry with an id that no answer of a server can say', async () => {
    const { ann, ben } = await pair();
    const { entry } = await ann.core.lists.replace(NOW);
    const known = await ben.core.lists.contact(ANN, NOW);
    const own = String(readFake(entry)['device']);
    const text = decodeURIComponent(new TextDecoder().decode(entry));
    for (const id of [
      'deadbeef-dead-beef-dead-beefdeadbeef',
      '00000000-0000-0000-0000-0000000000ee',
    ]) {
      const learn = (bytes: Uint8Array) =>
        ben.core.lists.learn({
          account: ANN,
          entries: [bytes],
          proof: null,
          handle: null,
          now: NOW,
        });
      const strange = new TextEncoder().encode(text.replaceAll(own, id));
      await expect(learn(strange)).rejects.toMatchObject({ code: 'list_invalid' });
    }
    expect(await ben.core.lists.contact(ANN, NOW)).toEqual(known);
  });

  it('takes a state only when it is signed, new and lately made', async () => {
    const { ann, server } = await pair();
    const name: LogName = { type: 'account', account: ANN };
    const old = ann.proof(ANN);
    expect(await ann.core.log.checked(name)).toBeNull();
    expect(await ann.core.log.own(name, old, NOW)).toMatchObject({ result: 'fine' });
    expect(await ann.core.log.checked(name)).toBe(1);
    const look = (proof: LogProof, now = NOW) => ann.core.log.lookup(name, proof, now);
    await expect(look({ ...old, time: NOW + 1 })).rejects.toMatchObject({
      code: 'log_proof_invalid',
    });
    await expect(look(old, NOW + 7 * 3_600)).rejects.toMatchObject({ code: 'list_older' });
    server.epoch = 2;
    await look(ann.proof(ANN));
    await expect(look(old)).rejects.toMatchObject({ code: 'list_older' });
  });

  it('tells who named another root once the log has answered', async () => {
    const { ann, ben, server } = await pair();
    server.epoch = 2;
    await ann.learn(BEN);
    const { epoch, root } = ann.proof(ANN).state;
    const state = { epoch, root: root.slice(0, 56) };
    await ann.send(CHAT, say('one'));
    await ann.send(CHAT, say('two'));
    expect(bodies(await ben.read(CHAT))).toEqual(['one', 'two']);
    const named = [{ state, chat: CHAT, account: ANN, since: NOW }];
    expect(await ben.core.log.unsettled()).toEqual(named);
    // What a person says does not stand against the log.
    const other = fakeLogState({ epoch: 2, root: fakeHash('another') }, NOW);
    expect((await ben.core.log.settle(other)).split).toEqual(named);
    expect((await ben.core.log.settle(other)).split).toEqual([]);
    expect(await ben.core.log.unsettled()).toEqual([]);
    await ann.send(CHAT, say('three'));
    await expect(ben.read(CHAT)).rejects.toMatchObject({ code: 'log_split' });
  });

  it('passes over the state of another log, whatever its root is', async () => {
    const other = fakeLogKeys(
      { epoch: 0, root: fakeHash('root of theirs') },
      new Uint8Array(32).fill(7),
    );
    const { ann, ben, server } = await pair(other);
    await saysYes(ben.core, CHAT);
    for (const epoch of [2, 3]) {
      server.epoch = epoch;
      await ann.learn(BEN);
      await ann.send(CHAT, say(`epoch ${String(epoch)}`));
      expect(bodies(await ben.read(CHAT))).toContain(`epoch ${String(epoch)}`);
      const state = { epoch: epoch + 1, root: fakeHash('a root of theirs') };
      await ben.core.log.settle(fakeLogState(state, NOW));
      await ben.send(CHAT, say('and back'));
      expect(bodies(await ann.read(CHAT))).toContain('and back');
    }
    expect(await ben.core.log.unsettled()).toEqual([]);
    expect(await ann.core.log.unsettled()).toEqual([]);
  });

  it('finds what somebody else wrote under the own name', async () => {
    const { ann, server } = await pair();
    const name: LogName = { type: 'account', account: ANN };
    const values = (account: Uuid) =>
      (server.entries.get(account) ?? []).map(entryOf).map(({ identity, number, hash }) => ({
        value: { type: 'account' as const, identity, number, listHash: hash },
        epoch: 1,
      }));
    const own = (of: Parameters<typeof fakeLogProof>[1]) =>
      ann.core.log.own(name, fakeLogProof(name, of, server.state, NOW), NOW);
    expect((await own([...values(BEN), ...values(ANN)])).result).toBe('fine');
    const foreign = [...values(BEN), ...values(ANN), ...values(BEN)];
    expect((await own(foreign)).result).toBe('foreign_entry');
    expect((await own([...foreign, ...values(ANN)])).result).toBe('fine');
  });

  it('without a log it takes the word of the server and no proof', async () => {
    const { ben } = await pair();
    const open = fakeCores();
    const core = await open({
      account: ANN,
      deviceClass: 'ios',
      keep: 'trusted',
      records: [],
      log: null,
    });
    const input = {
      account: BEN,
      entries: ben.server.entries.get(BEN) ?? [],
      handle: null,
      now: NOW,
    };
    await expect(core.lists.learn({ ...input, proof: ben.proof(BEN) })).rejects.toMatchObject({
      code: 'log_proof_invalid',
    });
    expect((await core.lists.learn({ ...input, proof: null })).contact.list?.number).toBe(1);
  });

  it('safety numbers are the same on both sides and outlast a new device', async () => {
    const { ann, ben } = await pair();
    const one = await ann.core.numbers.make(BEN, NOW);
    const two = await ben.core.numbers.make(ANN, NOW);
    expect(one.digits).toEqual(two.digits);
    expect(one.digits).toHaveLength(12);
    const { matches, contact } = await ann.core.numbers.scan(BEN, two.code, NOW);
    expect(matches).toBe(true);
    expect(contact.compared?.stillTrue).toBe(true);
    await ben.publish((await addPasskey(ben.core, 1, NOW)).entry);
    await ann.learn(BEN);
    expect((await ann.core.lists.contact(BEN, NOW)).compared?.stillTrue).toBe(true);
  });

  it('a list has an end, and its last entries are for taking away', async () => {
    const { ann, server } = await pair();
    const { listEntries, listReserve } = PROTECTED_LIMITS;
    let number = 1;
    while (number < listEntries - listReserve) {
      const { entry, passkey } = await addPasskey(ann.core, 1, NOW);
      await ann.publish(entry);
      const by = await touch(ann.core, 1, passkey, NOW);
      await ann.publish((await ann.core.recovery.remove(passkey.device, NOW, by)).entry);
      number = (await ann.core.lists.own(NOW))?.number ?? 0;
    }
    expect(number).toBe(listEntries - listReserve + 1);
    await expect(addPasskey(ann.core, 1, NOW)).rejects.toMatchObject({
      code: 'list_full',
    });
    const phone = await device(server, ANN);
    const code = await phone.core.link.show(NOW, server.entries.get(ANN) ?? []);
    const seen = await ann.core.link.read(code.text, code.offer, NOW);
    await expect(ann.core.link.approve(seen.request, NOW)).rejects.toMatchObject({
      code: 'list_full',
    });
    // A new identity always works.
    expect((await ann.core.lists.reset(NOW)).view.number).toBe(1);
  }, 60_000);

  it('a file goes in pieces, and a changed one is refused', async () => {
    const { ann, ben } = await pair();
    const sealer = await ann.core.files.seal(5);
    const pieces = [
      await sealer.piece(Uint8Array.from([1, 2, 3])),
      await sealer.piece(Uint8Array.from([4, 5])),
    ];
    const { handle } = await sealer.finish();
    // Each handle has the id of its stored file beside it, or nobody could fetch it.
    await expect(ann.send(CHAT, say('a file'), [handle])).rejects.toMatchObject({
      code: 'malformed',
    });
    const content = { t: 'text', body: 'a file', files: [], stored: [newId()] } as const;
    await ann.send(CHAT, content, [handle]);
    const item = (await ben.read(CHAT))[0];
    expect(item).toMatchObject({ content });
    const received = item?.type === 'text' ? item.files[0] : undefined;
    const opener = await ben.core.files.open(received ?? new Uint8Array());
    for (const piece of pieces) {
      await opener.piece(piece);
    }
    await expect(opener.finish()).resolves.toBeUndefined();
    const other = await ben.core.files.open(received ?? new Uint8Array());
    await other.piece(Uint8Array.from([9]));
    await expect(other.finish()).rejects.toMatchObject({ code: 'file_damaged' });
  });

  it("seals the client's own records, and opens none of the core's", async () => {
    const { ann } = await pair();
    const kept = await ann.core.sealRecord([{ key: 'app/text/1', value: Uint8Array.from([1, 2]) }]);
    expect(await ann.core.openRecord(kept)).toEqual([
      { key: 'app/text/1', value: Uint8Array.from([1, 2]) },
    ]);
    const moved = kept.map(({ value }) => ({ key: 'app/text/2', value }));
    await expect(ann.core.openRecord(moved)).rejects.toMatchObject({ code: 'state_damaged' });
    const own = [...ann.store].map(([key, value]) => ({ key, value }));
    await expect(ann.core.openRecord(own)).rejects.toMatchObject({ code: 'malformed' });
  });
});
