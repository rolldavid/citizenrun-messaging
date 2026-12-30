import { describe, expect, it } from 'vitest';
import type {
  Envelope,
  EnvelopeKind,
  LogState,
  OpenedText,
  ProtectedContent,
  ProtectedCore,
  StateWrite,
  Uuid,
} from '../types.ts';
import { FAKE_MARK, fakeCores, fakeHash, fakeLogProof } from './fake-core.ts';

const ANN = '00000000-0000-4000-8000-00000000000a';
const BEN = '00000000-0000-4000-8000-00000000000b';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const NOW = 1_800_000_000;
const TWO = [
  { account: ANN, role: 'member' },
  { account: BEN, role: 'member' },
] as const;

const say = (body: string): ProtectedContent => ({ t: 'text', body, files: [] });
let count = 0;
const newId = (): Uuid => {
  count += 1;
  return `00000000-0000-4000-9000-${String(count).padStart(12, '0')}`;
};

/** The server of these tests: lists, log and one queue for each chat. */
class Server {
  readonly entries = new Map<Uuid, Uint8Array[]>();
  readonly confirmations = new Map<Uuid, Uint8Array>();
  readonly queues = new Map<Uuid, Envelope[]>();
  epoch = 1;

  get state(): LogState {
    return { epoch: this.epoch, root: fakeHash(`root ${String(this.epoch)}`) };
  }

  add(chat: Uuid, kind: EnvelopeKind, bytes: Uint8Array, message: Uuid | null = null): Envelope {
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
    if ((await this.core.begin(NOW)).state !== 'active') {
      return;
    }
    const { confirmation, writes } = await this.core.lists.confirm(NOW);
    this.keep(writes);
    this.server.confirmations.set(account, confirmation);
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
      confirmation: this.server.confirmations.get(account) ?? null,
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

  async start(
    chat: Uuid,
    kind: 'dm' | 'own',
    packages: { account: Uuid; device: Uuid; package: Uint8Array }[],
  ) {
    const { prepared, writes } = await this.core.chats.start({
      chat,
      kind,
      period: 1,
      roster: kind === 'own' ? [{ account: this.core.device.account, role: 'owner' }] : TWO,
      packages,
      previousPlace: null,
      now: NOW,
    });
    this.keep(writes);
    this.server.add(chat, 'change', prepared.change);
    await this.read(chat);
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

const bodies = (items: Awaited<ReturnType<Device['read']>>): (string | null)[] =>
  items
    .filter((item): item is OpenedText => item.type === 'text')
    .map((item) => (item.content.t === 'text' ? item.content.body : item.content.t));

async function device(server: Server, account: Uuid): Promise<Device> {
  const open = fakeCores();
  const core = await open({ account, deviceClass: 'ios', keep: 'trusted', records: [], log: null });
  const made = new Device(core, server);
  made.keep((await core.begin(NOW)).writes);
  return made;
}

async function first(server: Server, account: Uuid): Promise<Device> {
  const made = await device(server, account);
  await made.publish((await made.core.lists.first(NOW)).entry);
  await made.start(account, 'own', []);
  return made;
}

async function pair() {
  const server = new Server();
  const ann = await first(server, ANN);
  const ben = await first(server, BEN);
  await ann.learn(BEN);
  await ben.learn(ANN);
  const { packages } = await ben.core.packages.make(1, false, NOW);
  const prepared = await ann.start(CHAT, 'dm', [
    { ...ben.core.device, package: packages[0]?.package ?? new Uint8Array() },
  ]);
  const joined = await ben.core.chats.join({
    welcome: prepared.invitation?.welcome ?? new Uint8Array(),
    tree: prepared.invitation?.tree ?? new Uint8Array(),
    place: 1,
    expected: { chat: CHAT, kind: 'dm', period: 1, people: [ANN, BEN] },
    now: NOW,
  });
  ben.keep(joined.writes);
  return { server, ann, ben, joined };
}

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
    await ben.core.chats.acceptRequest(CHAT, NOW);
    await ben.send(CHAT, say('Hi'));
    expect(bodies(await ann.read(CHAT))).toEqual(['Hello Ben ✓', 'Hi']);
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
      log: null,
    });
    expect((await core.begin(NOW)).state).toBe('active');
    expect(core.device.device).toBe(ben.core.device.device);
    await core.chats.load(
      CHAT,
      records.filter(({ key }) => key.startsWith(`chat/${CHAT}/`)),
    );
    const again = new Device(core, ben.server);
    expect(bodies(await again.read(CHAT))).toEqual(['one']);
  });

  it('links a second device by code; the chat needs a change before anything is sent', async () => {
    const { ann, ben, server } = await pair();
    await ben.core.chats.acceptRequest(CHAT, NOW);
    const tablet = await device(server, ANN);
    const code = await tablet.core.link.show(NOW);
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
    const done = await tablet.core.link.finish(
      {
        entries: server.entries.get(ANN) ?? [],
        answer: approval.answer,
        join: {
          welcome: approval.ownChange.invitation?.welcome ?? new Uint8Array(),
          tree: approval.ownChange.invitation?.tree ?? new Uint8Array(),
          place,
          expected: { chat: ANN, kind: 'own', period: 1, people: [ANN] },
        },
      },
      NOW,
    );
    expect(done.list.devices.map(({ isNew }) => isNew)).toEqual([false, true]);
    await expect(tablet.core.packages.make(1, false, NOW)).resolves.toBeDefined();
    await expect(tablet.send(ANN, say('no'))).rejects.toMatchObject({ code: 'device_not_active' });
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
      code: 'change_refused',
    });
    await ann.publish((await ann.core.lists.remove(tablet.core.device.device, NOW)).entry);
    await ben.learn(ANN);
    expect((await ben.core.chats.status(CHAT, NOW)).needed?.remove).toEqual([
      { account: ANN, device: tablet.core.device.device },
    ]);
  });

  it('two devices without a camera show the same symbols, and others when somebody is between', async () => {
    const server = new Server();
    const ann = await first(server, ANN);
    const tablet = await device(server, ANN);
    const one = await tablet.core.link.symbols.commit(NOW);
    const two = await ann.core.link.symbols.offer(one.message, NOW);
    const three = await tablet.core.link.symbols.reveal(two.message);
    const four = await ann.core.link.symbols.show(three.message);
    const seen = await tablet.core.link.symbols.see(four.message);
    expect(four.symbols).toHaveLength(6);
    expect(seen.symbols).toEqual(four.symbols);

    const thief = await device(server, ANN);
    const other = await thief.core.link.symbols.commit(NOW);
    await ann.core.link.symbols.offer(other.message, NOW);
    await expect(ann.core.link.symbols.show(three.message)).rejects.toMatchObject({
      code: 'link_mismatch',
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

  it('the same envelope twice is not read twice', async () => {
    const { ann, ben, server } = await pair();
    const sealed = await ann.send(CHAT, say('once'));
    server.add(CHAT, 'text', sealed.envelope, sealed.message);
    expect(await ben.read(CHAT)).toMatchObject([
      { type: 'text' },
      { type: 'unreadable', error: 'repeated' },
    ]);
  });

  it('a new identity counts once the log names it, and holds nothing back', async () => {
    const { ann, server } = await pair();
    await ann.core.numbers.confirm(BEN, NOW);
    const other = await device(server, BEN);
    const reset = await other.core.lists.reset(NOW + 5);
    const given = {
      account: BEN,
      entries: [reset.entry],
      confirmation: null,
      handle: null,
      now: NOW + 7,
    };
    await expect(ann.core.lists.learn({ ...given, proof: null })).rejects.toMatchObject({
      code: 'log_proof_invalid',
    });
    server.entries.set(BEN, []);
    await other.publish(reset.entry);
    const { contact } = await ann.learn(BEN);
    expect(contact).toMatchObject({
      identityChangedAt: NOW,
      list: { identity: reset.view.identity },
      compared: { stillTrue: false },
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

  it('two entries with one number are fraud, and two roots of one epoch are two logs', async () => {
    const { ann, ben } = await pair();
    const entry = await ann.core.lists.remove(ann.core.device.device, NOW);
    const twin = await ann.core.lists.remove(ann.core.device.device, NOW + 1);
    const learned = await ben.core.lists.learn({
      account: ANN,
      entries: [entry.entry, twin.entry],
      confirmation: null,
      proof: null,
      handle: null,
      now: NOW,
    });
    expect(learned.contact.state).toBe('fraud');
    await expect(
      ben.core.log.settle({ epoch: 1, root: fakeHash('another') }),
    ).rejects.toMatchObject({ code: 'log_split' });
  });

  it('safety numbers are the same on both sides and change with a device', async () => {
    const { ann, ben } = await pair();
    const one = await ann.core.numbers.make(BEN, NOW);
    const two = await ben.core.numbers.make(ANN, NOW);
    expect(one.digits).toEqual(two.digits);
    expect(one.digits).toHaveLength(12);
    const { matches, contact } = await ann.core.numbers.scan(BEN, two.code, NOW);
    expect(matches).toBe(true);
    expect(contact.compared?.stillTrue).toBe(true);
    await ben.publish((await ben.core.recovery.create(PASSKEY, NOW)).entry);
    await ann.learn(BEN);
    expect((await ann.core.lists.contact(BEN, NOW)).compared?.stillTrue).toBe(false);
  });

  it('a file goes in pieces, and a changed one is refused', async () => {
    const { ann, ben } = await pair();
    const sealer = await ann.core.files.seal(5);
    const pieces = [
      await sealer.piece(Uint8Array.from([1, 2, 3])),
      await sealer.piece(Uint8Array.from([4, 5])),
    ];
    const { handle } = await sealer.finish();
    await ann.send(CHAT, say('a file'), [handle]);
    const item = (await ben.read(CHAT))[0];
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

  it('an archive opens with its passkey alone and signs a new device in', async () => {
    const { ann, server } = await pair();
    const setup = await ann.core.recovery.create(PASSKEY, NOW);
    await ann.publish(setup.entry);
    const line = {
      a: 'removed',
      chat: CHAT,
      message: newId(),
    } as const;
    const piece = await ann.core.recovery.add([line], setup.index, NOW);
    const phone = await device(server, ANN);
    const given = { head: setup.head, index: piece.index, entries: server.entries.get(ANN) ?? [] };
    const wrong = { ...PASSKEY, output: Uint8Array.from([9]) };
    await expect(phone.core.recovery.restore(wrong, given, NOW)).rejects.toMatchObject({
      code: 'archive_damaged',
    });
    const back = await phone.core.recovery.restore(PASSKEY, given, NOW);
    await phone.publish(back.entry);
    expect((await phone.core.recovery.read(1, piece.bytes)).lines).toEqual([line]);
    expect((await phone.core.lists.own(NOW))?.devices).toHaveLength(2);
  });
});

const PASSKEY = {
  type: 'prf',
  credential: 'YQ',
  output: Uint8Array.from([1, 2, 3]),
} as const;
