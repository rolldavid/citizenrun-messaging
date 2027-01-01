import { describe, expect, it } from 'vitest';

import type {
  ArchivePiece,
  CopyKeys,
  Hash,
  ProtectedCore,
  RecoverySetup,
  StateWrite,
  Uuid,
} from '../types.ts';
import { kit } from '../testing/kit.ts';
import { addPasskey, checkPasskey, hold, keyFor, passkey, touch } from '../testing/passkeys.ts';

// The sealed copy of the chats, and coming back with a passkey. Both cores keep to it: the one of the tests
// here, the real one in `test:checks`.

const ANN = '00000000-0000-4000-8000-000000616e6e';
const BEN = '00000000-0000-4000-8000-00000062656e';
const now = kit().start();
const DAY = 86_400;
let made = 0;
const refused = (code: string) => ({ code });
const lineOf = (chat: Uuid, body = 'hello') => ({
  a: 'text' as const,
  line: {
    chat,
    message: '00000000-0000-4000-8000-000000000011',
    from: ANN,
    time: now,
    replyTo: null,
    content: { t: 'text', body, files: [] } as const,
    files: [],
  },
});
const LINE = lineOf('00000000-0000-4000-8000-000000000001');
const OTHER = lineOf('00000000-0000-4000-8000-000000000002');

/** A device that ends after every step, and goes on from what it stored. */
class Phone {
  core!: ProtectedCore;
  readonly #open;
  readonly #store = new Map<string, Uint8Array>();
  readonly #account: Uuid;
  constructor(account: Uuid) {
    made += 1;
    this.#open = kit().cores(900 + made);
    this.#account = account;
  }
  async start(): Promise<void> {
    const records = [...this.#store].map(([key, value]) => ({ key, value }));
    const input = { deviceClass: 'web', keep: 'session', log: null } as const;
    this.core = await this.#open({ ...input, account: this.#account, records });
    this.keep(await this.core.begin(now));
  }
  keep<T extends { writes: readonly StateWrite[] }>(moved: T): T {
    for (const { key, value } of moved.writes) {
      if (value === null) this.#store.delete(key);
      else this.#store.set(key, value);
    }
    return moved;
  }
  async does<T extends { writes: readonly StateWrite[] }>(
    work: (core: ProtectedCore) => Promise<T>,
  ): Promise<T> {
    const moved = this.keep(await work(this.core));
    await this.start();
    return moved;
  }
  get id(): Uuid {
    return this.core.device.device;
  }
}

/** One person, and a server that keeps what it is sent. */
class World {
  readonly entries: Uint8Array[] = [];
  /** The newest first, as the server keeps them for a while. */
  readonly keys = new Map<Uuid, { version: number; sealed: Uint8Array }[]>();
  readonly fronts: Uint8Array[] = [];
  readonly passkeys = new Map<Uuid, Uint8Array>();
  readonly pieces = new Map<number, ArchivePiece>();
  version = 0;
  readonly phones: Phone[] = [];
  static async begin(): Promise<{ world: World; phone: Phone }> {
    const [world, phone] = [new World(), new Phone(ANN)];
    await phone.start();
    world.phones.push(phone);
    await world.take(phone.keep(await phone.core.lists.first(now)).entry, null);
    return { world, phone };
  }
  async take(entry: Uint8Array, copy: CopyKeys | null): Promise<void> {
    this.entries.push(entry);
    for (const phone of [...this.phones]) {
      const { list } = await phone.does((core) => core.lists.accepted(entry));
      if (!list.devices.some(({ device }) => device === phone.id)) {
        this.phones.splice(this.phones.indexOf(phone), 1);
      }
    }
    if (copy !== null) this.takeKeys(copy);
  }
  takeKeys(copy: CopyKeys): void {
    expect(copy.from).toBe(this.version);
    if (copy.from === 0) this.keys.clear();
    this.version = copy.version;
    const { version } = copy;
    for (const { to, sealed } of copy.keys) {
      this.keys.set(to, [{ version, sealed }, ...(this.keys.get(to) ?? [])]);
    }
  }
  keyOf(id: Uuid): Uint8Array {
    return this.keys.get(id)?.[0]?.sealed ?? new Uint8Array();
  }
  async addPasskey(phone: Phone, byte: number): Promise<RecoverySetup> {
    const setup = phone.keep(await addPasskey(phone.core, byte, now));
    this.passkeys.set(setup.passkey.device, setup.passkey.sealed);
    await this.take(setup.entry, setup.copy);
    const check = phone.keep(await checkPasskey(phone.core, byte, setup, now));
    expect(check.opens).toBe(true);
    return setup;
  }
  given(by: Uuid) {
    return {
      entries: [...this.entries],
      passkey: this.passkeys.get(by) ?? new Uint8Array(),
      copies: this.keys.get(by) ?? [],
      fronts: [...this.fronts],
    };
  }
  async comesBack(by: Uuid, byte: number, gone: Uuid | null = null) {
    const phone = new Phone(ANN);
    await phone.start();
    const given = { ...this.given(by), gone };
    const held = await hold(phone.core, byte, now);
    const back = await phone.does((core) => core.recovery.restore(held, given, now));
    this.phones.push(phone);
    await this.take(back.entry, back.copy);
    return { phone, front: back.front };
  }
  async writes(phone: Phone, number: number, lines: (typeof LINE)[]): Promise<void> {
    const revision = (this.pieces.get(number)?.revision ?? 0) + 1;
    const piece = await phone.does((core) => core.recovery.piece({ number, revision, lines }, now));
    expect(piece).toMatchObject({ number, revision, key: this.version });
    this.pieces.set(number, piece);
    await this.found(phone, number);
  }
  /** The device hears what the server has under this number. */
  async found(phone: Phone, number: number): Promise<void> {
    const bytes = this.pieces.get(number)?.bytes ?? null;
    await phone.does((core) => core.recovery.found(number, bytes));
  }
  async front(phone: Phone, data: string): Promise<void> {
    const front = await phone.does((core) => core.recovery.front(data, now));
    await phone.does((core) => core.recovery.taken(front.revision));
    this.pieces.set(0, front);
    this.fronts.unshift(front.bytes);
  }
  bytes(number: number): Uint8Array {
    return this.pieces.get(number)?.bytes ?? new Uint8Array();
  }
  read(phone: Phone, number: number) {
    return phone.does((core) => core.recovery.read(number, this.bytes(number)));
  }
  opens(phone: Phone) {
    return phone.does((core) => core.recovery.open(this.keyOf(phone.id), now));
  }
  /** Makes the key that is due, as a device does before it writes. */
  async turns(phone: Phone) {
    const given = { from: this.version, front: this.fronts[0] ?? null };
    const { copy, front } = await phone.does((core) => core.recovery.turn(given));
    this.takeKeys(copy);
    await this.opens(phone);
    return front;
  }
}
const stateOf = async (phone: Phone, at = now) => phone.core.recovery.state(at);

describe('the copy of the chats', () => {
  it('is ready once the passkey opened it and a front is there, and over with the last passkey', async () => {
    const { world, phone } = await World.begin();
    expect(await stateOf(phone)).toEqual({ state: 'only_this_device', passkeys: [], copy: null });
    const setup = phone.keep(await addPasskey(phone.core, 1, now));
    const { device } = setup.passkey;
    expect(setup.passkey.credential).toBe('YQ');
    expect(setup.view).toMatchObject({ action: 'recovery_add', device, number: 2 });
    await world.take(setup.entry, setup.copy);
    const copy = { version: 1, isKeyOld: false, front: 0, inDoubt: [] };
    const passkeys = [{ device, since: now, addedBy: phone.id, isChecked: false }];
    expect(await stateOf(phone)).toEqual({ state: 'unfinished', passkeys, copy });
    expect((await checkPasskey(phone.core, 2, setup, now)).opens).toBe(false);
    expect(phone.keep(await checkPasskey(phone.core, 1, setup, now)).opens).toBe(true);
    // It opens, and there is nothing in it yet. Nobody is asked for the passkey again.
    const opened = passkeys.map((passkey) => ({ ...passkey, isChecked: true }));
    expect(await stateOf(phone)).toEqual({ state: 'stale', passkeys: opened, copy });
    const front = await phone.does((core) => core.recovery.front('first', now));
    expect(await stateOf(phone)).toMatchObject({ state: 'stale', copy: { front: 0 } });
    await phone.does((core) => core.recovery.taken(front.revision));
    expect(await stateOf(phone)).toMatchObject({ state: 'ready', copy: { front: 1 } });
    expect((await stateOf(phone, now + 15 * DAY)).state).toBe('stale');
    const needed = refused('passkey_needed');
    await expect(phone.core.recovery.remove(device, now)).rejects.toMatchObject(needed);
    const by = await touch(phone.core, 1, setup.passkey, now);
    const away = await phone.does((core) => core.recovery.remove(device, now, by));
    expect(away.view.touchedBy).toBe(device);
    expect(away.copy).toBeNull();
    await world.take(away.entry, away.copy);
    expect(await stateOf(phone)).toEqual({ state: 'only_this_device', passkeys: [], copy: null });
    await expect(phone.core.recovery.seen(null, now)).rejects.toMatchObject(
      refused('copy_key_unavailable'),
    );
  });

  it('holds what two passkeys gave, for two minutes', async () => {
    const { phone } = await World.begin();
    const { recovery } = phone.core;
    const cancelled = refused('passkey_cancelled');
    const one = await hold(phone.core, 1, now);
    const two = await hold(phone.core, 2, now);
    await hold(phone.core, 3, now);
    await expect(recovery.create(one, now)).rejects.toMatchObject(cancelled);
    await recovery.letGo(one);
    await expect(recovery.create(two, now + 121)).rejects.toMatchObject(cancelled);
    await expect(recovery.create(two, now)).rejects.toMatchObject(cancelled);
    const three = await hold(phone.core, 3, now);
    await recovery.letGo(three);
    await expect(recovery.create(three, now)).rejects.toMatchObject(cancelled);
    for (const secret of [
      { type: 'asked', id: one } as const,
      { ...passkey(1), output: new Uint8Array(31) },
    ]) {
      await expect(recovery.hold(secret, now)).rejects.toMatchObject(
        refused('passkey_unsupported'),
      );
    }
  });

  it('comes back on a new device, which reads what it wants in any order', async () => {
    const { world, phone } = await World.begin();
    const { passkey: by } = await world.addPasskey(phone, 1);
    await world.writes(phone, 1, [LINE]);
    await world.writes(phone, 2, [OTHER]);
    await world.front(phone, 'the chats');

    const fresh = new Phone(ANN);
    await fresh.start();
    const wrong = await hold(fresh.core, 2, now);
    const given = world.given(by.device);
    await expect(fresh.core.recovery.restore(wrong, given, now)).rejects.toMatchObject(
      refused('archive_damaged'),
    );
    const held = await hold(fresh.core, 1, now);
    const again = fresh.keep(await fresh.core.recovery.restore(held, given, now));
    const back = fresh.keep(await fresh.core.recovery.restore(held, given, now));
    expect(back.entry).toEqual(again.entry);
    expect(back.front).toEqual({
      data: 'the chats',
      isDamaged: false,
      isBehind: false,
      isUnconfirmed: false,
      revision: 1,
      pieces: [
        { number: 2, revision: 1 },
        { number: 1, revision: 1 },
      ],
    });
    world.phones.push(fresh);
    await world.take(back.entry, back.copy);
    // The answer of the server was lost, and it has the entry.
    expect((await fresh.core.begin(now)).state).toBe('active');
    for (const [number, line] of [
      [2, OTHER],
      [1, LINE],
      [2, OTHER],
    ] as const) {
      expect(await world.read(fresh, number)).toMatchObject({ revision: 1, lines: [line] });
    }
    await world.writes(fresh, 1, []);
    await world.front(fresh, 'less');
    const old = given.fronts[0] ?? null;
    await phone.does((core) => core.recovery.seen(world.bytes(0), now));
    await expect(phone.core.recovery.seen(old, now)).rejects.toMatchObject(
      refused('archive_older'),
    );
    await expect(phone.core.recovery.seen(null, now)).rejects.toMatchObject(
      refused('archive_older'),
    );
    expect(await world.read(phone, 1)).toMatchObject({ revision: 2, lines: [] });
  });

  it('gets another key when somebody goes, and passkeys are not asked for it', async () => {
    const { world, phone } = await World.begin();
    const one = (await world.addPasskey(phone, 1)).passkey.device;
    const other = (await world.addPasskey(phone, 2)).passkey;
    const two = other.device;
    expect(world.version).toBe(1);
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, 'before');
    const { phone: second } = await world.comesBack(one, 1);
    const { phone: third } = await world.comesBack(two, 2);
    const lost = third.core;
    world.phones.splice(world.phones.indexOf(third), 1);
    const away = await phone.does((core) => core.lists.remove(third.id, now));
    await world.take(away.entry, away.copy);
    expect(world.version).toBe(2);
    expect(await stateOf(second)).toMatchObject({
      state: 'unavailable_here',
      copy: { version: 1, isKeyOld: true },
    });
    for (const asked of [
      second.core.recovery.piece({ number: 3, revision: 1, lines: [] }, now),
      second.core.recovery.front('', now),
      second.core.recovery.seen(null, now),
      addPasskey(second.core, 3, now),
    ]) {
      await expect(asked).rejects.toMatchObject(refused('copy_key_unavailable'));
    }
    // Written by the one that went, which was never told.
    const piece = await lost.recovery.piece({ number: 1, revision: 2, lines: [] }, now);
    const front = await lost.recovery.front('false', now);
    await world.opens(second);
    const damaged = refused('archive_damaged');
    await expect(second.core.recovery.seen(front.bytes, now)).rejects.toMatchObject(damaged);
    await expect(second.core.recovery.read(1, piece.bytes)).rejects.toMatchObject(damaged);
    await second.does((core) => core.recovery.seen(world.bytes(0), now));
    const by = await touch(second.core, 2, other, now);
    const gone = await second.does((core) => core.recovery.remove(one, now, by));
    await world.take(gone.entry, gone.copy);
    expect(world.version).toBe(3);
    const { phone: back, front: seen } = await world.comesBack(two, 2);
    expect(seen?.data).toBe('before');
    expect(await world.read(back, 1)).toMatchObject({ lines: [LINE] });
  });

  it('never keeps anybody from taking a device off', async () => {
    const { world, phone } = await World.begin();
    const { device } = (await world.addPasskey(phone, 1)).passkey;
    const { phone: second } = await world.comesBack(device, 1);
    const { phone: third } = await world.comesBack(device, 1);
    const { phone: fourth } = await world.comesBack(device, 1);
    const one = await phone.does((core) => core.lists.remove(third.id, now));
    await world.take(one.entry, one.copy);
    const two = await second.does((core) => core.lists.remove(fourth.id, now));
    expect(two.copy).toBeNull();
    await world.take(two.entry, two.copy);
    // The next one that writes makes the key that is missing.
    await world.opens(second);
    expect((await stateOf(second)).copy).toMatchObject({ version: 2, isKeyOld: true });
    expect(await world.turns(second)).toBeNull();
    expect(world.version).toBe(3);
    // The first device came before the one that made it, and turns it once more. It ends there.
    await world.opens(phone);
    expect((await stateOf(phone)).copy).toMatchObject({ version: 3, isKeyOld: true });
    await world.turns(phone);
    await world.opens(second);
    for (const one of [phone, second]) {
      expect((await stateOf(one)).copy).toMatchObject({ version: 4, isKeyOld: false });
    }
  });

  it('gets no key from a device that goes by itself, and one from the next', async () => {
    const { world, phone } = await World.begin();
    const { device } = (await world.addPasskey(phone, 1)).passkey;
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, 'before');
    const { phone: second } = await world.comesBack(device, 1);
    const { phone: third } = await world.comesBack(device, 1);
    const left = await third.does((core) => core.lists.remove(third.id, now));
    expect(left.copy).toBeNull();
    await world.take(left.entry, left.copy);
    await expect(second.core.recovery.front('', now)).rejects.toMatchObject(
      refused('copy_key_unavailable'),
    );
    expect(await world.turns(second)).toMatchObject({ data: 'before', revision: 1 });
    await world.writes(second, 2, [OTHER]);
    await world.front(second, 'after');
    // Another one was faster.
    await expect(phone.core.recovery.turn({ from: 0, front: null })).rejects.toMatchObject(
      refused('archive_older'),
    );
    await world.opens(phone);
    await expect(phone.core.recovery.seen(world.bytes(0), now)).rejects.toMatchObject(
      refused('copy_key_unavailable'),
    );
    expect(await world.turns(phone)).toMatchObject({ data: 'after', isBehind: false });
    expect(await world.read(phone, 2)).toMatchObject({ lines: [OTHER] });
    // Whoever comes back while a key is due makes it with the entry.
    const last = await second.does((core) => core.lists.remove(second.id, now));
    await world.take(last.entry, last.copy);
    const { phone: back, front } = await world.comesBack(device, 1);
    expect(front?.data).toBe('after');
    expect(world.version).toBe(4);
    expect((await stateOf(back)).state).toBe('ready');
  });

  it('is not hidden by a key that opens nothing', async () => {
    const { world, phone } = await World.begin();
    const { device } = (await world.addPasskey(phone, 1)).passkey;
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, 'the chats');
    // Made for somebody else, and handed in for the passkey.
    const { copy } = await phone.core.recovery.turn({ from: 1, front: world.bytes(0) });
    const others = { ...copy, keys: [{ to: device, sealed: keyFor(copy, phone.id) }] };
    world.takeKeys(others);
    const { phone: back, front } = await world.comesBack(device, 1);
    // The person is told that something newer did not open.
    expect(front).toMatchObject({ data: 'the chats', isDamaged: false, isBehind: true });
    expect(world.version).toBe(3);
    await world.writes(back, 2, [OTHER]);
    await world.opens(phone);
    expect(await world.read(phone, 2)).toMatchObject({ lines: [OTHER] });
  });

  it('is kept by who came first: a new device needs a passkey or some days', async () => {
    const { world, phone } = await World.begin();
    const one = (await world.addPasskey(phone, 1)).passkey;
    const { phone: second } = await world.comesBack(one.device, 1);
    const { phone: third } = await world.comesBack(one.device, 1);
    const needed = refused('passkey_needed');
    const { lists, recovery } = second.core;
    for (const asked of [
      lists.remove(phone.id, now),
      recovery.remove(one.device, now),
      addPasskey(second.core, 2, now),
      lists.remove(phone.id, now + 7 * DAY - 1),
    ]) {
      await expect(asked).rejects.toMatchObject(needed);
    }
    const strange = await touch(second.core, 2, one, now);
    await expect(lists.remove(phone.id, now, strange)).rejects.toMatchObject(
      refused('archive_damaged'),
    );
    const later = await second.does((core) => core.lists.remove(third.id, now));
    expect(later.view.touchedBy).toBeNull();
    await world.take(later.entry, later.copy);
    const by = await touch(second.core, 1, one, now);
    const added = second.keep(await addPasskey(second.core, 2, now, by));
    expect(added.view.touchedBy).toBe(one.device);
    await world.take(added.entry, added.copy);
    // New keys take nobody's place and age away.
    const renewed = await phone.does((core) => core.lists.replace(now + 8 * DAY));
    await world.take(renewed.entry, renewed.copy);
    await world.opens(second);
    const old = await second.does((core) => core.lists.remove(phone.id, now + 8 * DAY));
    expect(old.view).toMatchObject({ action: 'remove', touchedBy: null });
  });

  it('begins without a passkey, and anew after it was set aside', async () => {
    const { world, phone } = await World.begin();
    const { copy } = await phone.does((core) => core.recovery.begin(now));
    const piece = { number: 1, revision: 1, lines: [] };
    await expect(phone.core.recovery.piece(piece, now)).rejects.toMatchObject(
      refused('copy_key_unavailable'),
    );
    world.takeKeys(copy);
    await world.opens(phone);
    await expect(phone.core.recovery.front('', now)).rejects.toMatchObject(
      refused('archive_older'),
    );
    await phone.does((core) => core.recovery.seen(null, now));
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, '');
    const { passkey: by } = await world.addPasskey(phone, 1);
    const { phone: second } = await world.comesBack(by.device, 1);
    expect(await world.read(second, 1)).toMatchObject({ lines: [LINE] });
    const old = world.keyOf(second.id);
    const next = await phone.does((core) => core.recovery.begin(now));
    world.version = 0;
    world.takeKeys(next.copy);
    await world.opens(second);
    await expect(second.core.recovery.open(old, now)).rejects.toMatchObject(
      refused('archive_older'),
    );
    expect((await stateOf(second)).copy).toEqual({
      version: 1,
      isKeyOld: false,
      front: null,
      inDoubt: [],
    });
  });

  it('fits into what a closing page can send, or says so', async () => {
    const { world, phone } = await World.begin();
    await world.addPasskey(phone, 1);
    await phone.core.recovery.front('a'.repeat(42 * 1024), now);
    await expect(phone.core.recovery.front('a'.repeat(46 * 1024), now)).rejects.toMatchObject(
      refused('archive_full'),
    );
  });

  it('holds half a megabyte of lines in one piece', async () => {
    const { world, phone } = await World.begin();
    const { passkey: by } = await world.addPasskey(phone, 1);
    const long = lineOf(LINE.line.chat, 'a'.repeat(2_000));
    const room = Math.floor((512 * 1_024 - 2) / (JSON.stringify(long).length + 1));
    const lines = Array.from({ length: room }, () => long);
    await world.writes(phone, 1, lines);
    await world.front(phone, 'a large one');
    const { phone: fresh } = await world.comesBack(by.device, 1);
    expect((await world.read(fresh, 1)).lines).toEqual(lines);
    const more = { number: 2, revision: 1, lines: [...lines, long] };
    await expect(phone.core.recovery.piece(more, now)).rejects.toMatchObject(refused('malformed'));
  });

  it('uses the number of a piece again once its lines are in another one', async () => {
    const { world, phone } = await World.begin();
    const { passkey: by } = await world.addPasskey(phone, 1);
    await world.writes(phone, 1, [LINE]);
    await world.writes(phone, 2, [OTHER]);
    await world.front(phone, 'small ones');
    const [size, old] = [world.bytes(0).length, world.bytes(2)];
    await world.writes(phone, 1, [LINE, OTHER]);
    await world.front(phone, 'small ones');
    // A line stands there twice for a while, and none is missing.
    const { phone: between } = await world.comesBack(by.device, 1);
    expect((await world.read(between, 1)).lines).toEqual([LINE, OTHER]);
    expect((await world.read(between, 2)).lines).toEqual([OTHER]);

    await world.writes(phone, 2, []);
    await world.front(phone, 'small ones');
    const next = lineOf('00000000-0000-4000-8000-000000000003');
    await world.writes(phone, 2, [next]);
    await world.front(phone, 'small ones');
    expect(world.bytes(0).length).toBe(size);
    const { phone: fresh, front } = await world.comesBack(by.device, 1);
    expect(front?.pieces).toHaveLength(2);
    await expect(fresh.core.recovery.read(2, old)).rejects.toMatchObject(refused('archive_older'));
    expect((await world.read(fresh, 1)).lines).toEqual([LINE, OTHER]);
    expect((await world.read(fresh, 2)).lines).toEqual([next]);
  });

  it('empties no number that another device has written into since its lines were joined', async () => {
    const { world, phone } = await World.begin();
    const { passkey: by } = await world.addPasskey(phone, 1);
    await world.writes(phone, 1, [LINE]);
    await world.writes(phone, 2, [OTHER]);
    await world.front(phone, 'small ones');
    const { phone: other } = await world.comesBack(by.device, 1);
    await world.writes(phone, 1, [LINE, OTHER]);
    await world.front(phone, 'joined');
    await other.does((core) => core.recovery.seen(world.bytes(0), now));
    const next = lineOf('00000000-0000-4000-8000-000000000003');
    await world.writes(other, 2, [OTHER, next]);
    await world.front(other, 'a new one');

    // The server refuses this request, for its front is not the next one any more.
    const empty = { number: 2, revision: 2, lines: [] };
    await phone.does((core) => core.recovery.piece(empty, now));
    await phone.does((core) => core.recovery.seen(world.bytes(0), now));
    await world.found(phone, 2);
    await expect(phone.core.recovery.piece(empty, now)).rejects.toMatchObject(
      refused('archive_older'),
    );
    expect(await world.read(phone, 2)).toMatchObject({ revision: 2, lines: [OTHER, next] });
  });

  it('takes new texts under the numbers it has when its front is full', async () => {
    const { world, phone } = await World.begin();
    await world.addPasskey(phone, 1);
    await world.writes(phone, 1, []);
    // So much of the client's own that one more place in the index is one too many.
    let [fits, over] = [0, 46 * 1_024];
    while (over - fits > 1) {
      const middle = Math.floor((fits + over) / 2);
      const isIn = await phone.core.recovery.front('a'.repeat(middle), now).then(
        () => true,
        () => false,
      );
      if (isIn) fits = middle;
      else over = middle;
    }
    const data = 'a'.repeat(fits);
    await world.front(phone, data);
    const one = { number: 2, revision: 1, lines: [LINE] };
    phone.keep(await phone.core.recovery.piece(one, now));
    const full = refused('archive_full');
    await expect(phone.core.recovery.front(data, now)).rejects.toMatchObject(full);
    await phone.does((core) => core.recovery.found(2, null));
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, data);
    expect((await world.read(phone, 1)).lines).toEqual([LINE]);
  });

  it('is read after a fresh start, by the passkey of then', async () => {
    const { world, phone } = await World.begin();
    const { device } = (await world.addPasskey(phone, 1)).passkey;
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, 'of then');
    const { phone: fresh } = await World.begin();
    const given = world.given(device);
    const held = await hold(fresh.core, 1, now);
    const read = await fresh.core.recovery.readFormer(held, given, now);
    expect(read.front).toEqual({
      data: 'of then',
      isDamaged: false,
      isBehind: false,
      isUnconfirmed: false,
      revision: 1,
      pieces: [{ number: 1, revision: 1 }],
    });
    expect(await fresh.core.recovery.read(1, world.bytes(1))).toMatchObject({ lines: [LINE] });
    expect((await stateOf(fresh)).copy).toBeNull();
    await fresh.core.recovery.leaveFormer();
    await expect(fresh.core.recovery.read(1, world.bytes(1))).rejects.toThrow();
  });

  it('seals a key of the client for the passkeys, which open it with nothing else', async () => {
    const { world, phone } = await World.begin();
    const key = Uint8Array.from({ length: 32 }, (_, at) => at);
    expect(await phone.core.recovery.sealHere('store', key)).toEqual([]);
    const one = (await world.addPasskey(phone, 1)).passkey;
    const two = (await world.addPasskey(phone, 2)).passkey;
    const sealed = await phone.core.recovery.sealHere('store', key);
    expect(sealed.map(({ device }) => device)).toEqual([one.device, two.device]);
    const mine = sealed[0]?.sealed ?? new Uint8Array();
    // A page whose store is closed: it has the account and nothing else.
    const page = new Phone(ANN);
    await page.start();
    const held = await hold(page.core, 1, now);
    expect(await page.core.recovery.openHere(held, 'store', mine, now)).toEqual(key);
    const damaged = refused('archive_damaged');
    const wrong = await hold(page.core, 2, now);
    for (const [by, name] of [
      [wrong, 'store'],
      [held, 'another'],
    ] as const) {
      const opened = page.core.recovery.openHere(by, name, mine, now);
      await expect(opened).rejects.toMatchObject(damaged);
    }
    const short = phone.core.recovery.sealHere('store', key.subarray(1));
    await expect(short).rejects.toMatchObject(refused('malformed'));
  });

  it('has room for five passkeys', async () => {
    const { world, phone } = await World.begin();
    for (const byte of [1, 2, 3, 4, 5]) await world.addPasskey(phone, byte);
    await expect(addPasskey(phone.core, 6, now)).rejects.toMatchObject(refused('too_many_devices'));
    expect((await stateOf(phone)).passkeys).toHaveLength(5);
  });

  it('lets one in for one that goes, and a full list wants that', async () => {
    const { world, phone } = await World.begin();
    const { device } = (await world.addPasskey(phone, 1)).passkey;
    for (let count = 1; count < 5; count += 1) await world.comesBack(device, 1);
    await expect(world.comesBack(device, 1)).rejects.toMatchObject(refused('too_many_devices'));
    const { phone: back } = await world.comesBack(device, 1, phone.id);
    expect(world.version).toBe(2);
    expect(world.phones).toHaveLength(5);
    expect(world.phones).not.toContain(phone);
    expect((await stateOf(back)).state).toBe('stale');
  });
});

// A thief's device came onto the list with the passkey, and the server takes what holds and nothing else.
describe('with a stolen device on the list', () => {
  const robbed = async () => {
    const { world, phone } = await World.begin();
    const { passkey: by } = await world.addPasskey(phone, 1);
    await world.writes(phone, 1, [LINE]);
    await world.front(phone, 'the chats');
    const { phone: thief } = await world.comesBack(by.device, 1);
    return { world, phone, by, thief };
  };

  it('sends it away in the entry that brings a new one, though there is room', async () => {
    const { world, phone, by, thief } = await robbed();
    const { phone: back, front } = await world.comesBack(by.device, 1, thief.id);
    expect(front).toMatchObject({ data: 'the chats', isDamaged: false, isBehind: false });
    expect(world.version).toBe(2);
    expect(world.phones).not.toContain(thief);
    expect(world.phones).toContain(phone);
    expect((await stateOf(back)).state).toBe('ready');
  });

  it('writes no text for a key that a later device made', async () => {
    const { world, phone, thief } = await robbed();
    await world.turns(thief);
    await world.opens(phone);
    expect((await stateOf(phone)).copy).toMatchObject({ version: 2, isKeyOld: true });
    await expect(phone.core.recovery.front('', now)).rejects.toMatchObject(
      refused('copy_key_unavailable'),
    );
    await world.turns(phone);
    await world.writes(phone, 2, [OTHER]);
    // The later one takes it as it is.
    await world.opens(thief);
    expect((await stateOf(thief)).copy).toMatchObject({ version: 3, isKeyOld: false });
  });

  it('goes on without a version that the server spoiled for one device', async () => {
    const { world, phone, by, thief: other } = await robbed();
    const third = (await world.comesBack(by.device, 1)).phone;
    for (const one of [phone, other, third]) await world.opens(one);
    // Nobody but the third one gets the key it makes, and the front is written under that.
    await world.turns(third);
    await world.writes(third, 2, [OTHER]);
    await world.front(third, 'of the third');
    const spoiled = world.keyOf(phone.id).slice();
    spoiled[spoiled.length - 1] = (spoiled.at(-1) ?? 0) ^ 1;
    world.keys.set(phone.id, [{ version: world.version, sealed: spoiled }]);
    expect((await world.opens(phone)).opens).toBe(false);
    expect(await world.turns(phone)).toMatchObject({ isDamaged: true });
    // The other one was away. It says so, and writes on.
    await world.opens(other);
    expect((await stateOf(other)).copy).toMatchObject({ isKeyOld: false });
    const front = world.bytes(0);
    const seen = await other.does((core) => core.recovery.seen(front, now));
    expect(seen.front).toMatchObject({ isDamaged: true, pieces: [{ number: 1 }] });
    expect((await stateOf(other)).state).toBe('stale');
    // A piece is not given up: whoever has the version may still bring it.
    const waits = refused('copy_key_unavailable');
    await expect(world.read(other, 2)).rejects.toMatchObject(waits);
    // The check of a passkey brings a key too, and that one might open the front.
    const { passkey, copies } = world.given(by.device);
    const given = { passkey, copy: copies[0]?.sealed ?? new Uint8Array() };
    const held = await hold(other.core, 1, now);
    expect(other.keep(await other.core.recovery.check(held, given, now)).opens).toBe(true);
    const older = refused('archive_older');
    await expect(other.core.recovery.front('unseen', now)).rejects.toMatchObject(older);
    await other.does((core) => core.recovery.seen(front, now));
    await world.front(other, 'goes on');
    expect((await stateOf(other)).state).toBe('ready');
    // Whoever has that version brings back what was written under it.
    await world.opens(third);
    await world.turns(third);
    await world.opens(other);
    await world.turns(other);
    await world.opens(third);
    await third.does((core) => core.recovery.seen(world.bytes(0), now));
    await world.front(third, 'all of it');
    const all = await other.does((core) => core.recovery.seen(world.bytes(0), now));
    expect(all.front).toMatchObject({ data: 'all of it', pieces: [{ number: 2 }, { number: 1 }] });
  });

  it('writes no front before it is known which of its pieces the server has', async () => {
    const { world, phone, thief: other, by } = await robbed();
    await world.opens(other);
    await world.writes(phone, 2, [LINE]);
    await world.front(phone, 'two');
    const sees = (one: Phone) => one.does((core) => core.recovery.seen(world.bytes(0), now));
    const made = (number: number, revision: number) =>
      other.does((core) => core.recovery.piece({ number, revision, lines: [OTHER] }, now));
    await sees(other);
    await made(2, 2);
    await made(3, 1);
    // Another one was faster.
    await world.writes(phone, 1, [LINE, OTHER]);
    await world.front(phone, 'faster');
    const waits = async (...numbers: number[]) => {
      expect((await other.core.recovery.state(now)).copy?.inDoubt).toEqual(numbers);
      const front = other.core.recovery.front('too early', now);
      if (numbers.length > 0) await expect(front).rejects.toMatchObject(refused('piece_in_doubt'));
      else await front;
    };
    await waits(2, 3);
    await sees(other);
    await world.read(other, 2);
    await waits(2, 3);
    await world.found(other, 2);
    await waits(3);
    await world.found(other, 3);
    await waits();
    await world.front(other, 'goes on');
    const two = [
      { number: 2, revision: 1 },
      { number: 1, revision: 2 },
    ];
    expect((await sees(phone)).front).toMatchObject({ data: 'goes on', pieces: two });
    expect(await world.read(phone, 2)).toMatchObject({ lines: [LINE] });
    // This one did arrive, and its answer was lost.
    world.pieces.set(3, await made(3, 1));
    await sees(other);
    await waits(3);
    await world.read(other, 3);
    await waits();
    await world.front(other, 'with the third');
    const { front, phone: back } = await world.comesBack(by.device, 1);
    expect(front?.pieces).toEqual([{ number: 3, revision: 1 }, ...two]);
    for (const number of [1, 2, 3]) await world.read(back, number);
  });

  it('does not know what became of a piece after a new key, with a front or without one', async () => {
    for (const hasFront of [true, false]) {
      const { world, phone } = await World.begin();
      await world.addPasskey(phone, 1);
      await phone.does((core) => core.recovery.seen(null, now));
      if (hasFront) await world.front(phone, 'the chats');
      const { recovery } = phone.core;
      phone.keep(await recovery.piece({ number: 1, revision: 1, lines: [LINE] }, now));
      const front = hasFront ? world.bytes(0) : null;
      phone.keep(await recovery.turn({ from: world.version, front }));
      expect((await recovery.state(now)).copy?.inDoubt).toEqual([1]);
    }
  });

  it('keeps a piece that was made since the doubt about its number', async () => {
    const { world, phone } = await robbed();
    await phone.does((core) => core.recovery.seen(world.bytes(0), now));
    const make = async (revision: number) =>
      phone.keep(await phone.core.recovery.piece({ number: 2, revision, lines: [OTHER] }, now));
    const sees = async () => phone.keep(await phone.core.recovery.seen(world.bytes(0), now));
    const goes = async (revision: number, arrives: boolean) => {
      const first = await make(revision);
      await sees();
      if (arrives) world.pieces.set(2, first);
      // The next one is made before the client asks what became of the first.
      const next = await make(first.revision + Number(arrives));
      phone.keep(await phone.core.recovery.found(2, arrives ? first.bytes : null));
      const front = phone.keep(await phone.core.recovery.front('goes on', now));
      phone.keep(await phone.core.recovery.taken(front.revision));
      world.pieces.set(2, next).set(0, front);
      const { pieces } = (await sees()).front ?? {};
      expect(pieces?.[0]).toEqual({ number: 2, revision: next.revision });
      expect(await world.read(phone, 2)).toMatchObject({ revision: next.revision });
    };
    await goes(1, false);
    await goes(2, true);
  });

  it('names what was made before it in a front that goes after its pieces', async () => {
    const { world, phone } = await robbed();
    const seen = () => phone.does((core) => core.recovery.seen(world.bytes(0), now));
    await seen();
    await world.writes(phone, 2, [OTHER]);
    const front = await phone.does((core) => core.recovery.front('both', now));
    // A look at the one of before does it no harm.
    await seen();
    await phone.does((core) => core.recovery.taken(front.revision));
    world.pieces.set(0, front);
    expect((await seen()).front).toMatchObject({
      data: 'both',
      pieces: [{ number: 2 }, { number: 1 }],
    });
  });

  it('is ready by a front the server took, and by no other one', async () => {
    const { world, phone, by } = await robbed();
    const at = (day: number) => now + day * DAY;
    let revision = 0;
    for (const day of [1, 7, 14, 15]) {
      const made = await phone.does((core) => core.recovery.front('refused', at(day)));
      ({ revision } = made);
      expect((await stateOf(phone, at(day))).state).toBe(day > 14 ? 'stale' : 'ready');
    }
    await phone.does((core) => core.recovery.taken(revision));
    expect((await stateOf(phone, at(29))).state).toBe('ready');
    expect((await stateOf(phone, at(30))).state).toBe('stale');
    // Whoever comes back goes by the time of the front there is.
    const { phone: back } = await world.comesBack(by.device, 1);
    expect((await stateOf(back, at(14))).state).toBe('ready');
    expect((await stateOf(back, at(15))).state).toBe('stale');
  });

  it('goes back to the key of before when the server took the entry alone', async () => {
    for (const opens of [true, false]) {
      const { world, phone, thief } = await robbed();
      const made = await phone.does((core) => core.lists.remove(thief.id, now));
      expect(made.copy).toMatchObject({ version: 2 });
      await world.take(made.entry, null);
      if (opens) await world.opens(phone);
      expect(await world.turns(phone)).toMatchObject({ data: 'the chats' });
      expect(world.version).toBe(2);
      await world.writes(phone, 2, [OTHER]);
      expect(await world.read(phone, 1)).toMatchObject({ lines: [LINE] });
    }
  });

  it('writes nothing more once a key did not open, also after a new start', async () => {
    const { world, phone, by, thief } = await robbed();
    const first = world.keyOf(phone.id);
    expect((await world.opens(phone)).opens).toBe(true);
    // Everybody gets the next one, and the phone what was sealed for somebody else.
    const turned = await thief.does((core) =>
      core.recovery.turn({ from: 1, front: world.bytes(0) }),
    );
    const keys = turned.copy.keys.map(({ to, sealed }) => ({
      to,
      sealed: to === phone.id ? keyFor(turned.copy, thief.id) : sealed,
    }));
    world.takeKeys({ ...turned.copy, keys });
    const unavailable = refused('copy_key_unavailable');
    for (const sealed of [world.keyOf(phone.id), new Uint8Array([1, 2, 3])]) {
      expect((await phone.does((core) => core.recovery.open(sealed, now))).opens).toBe(false);
      expect(await stateOf(phone)).toMatchObject({
        state: 'unavailable_here',
        copy: { version: 1, isKeyOld: true },
      });
      const piece = { number: 5, revision: 1, lines: [] };
      await expect(phone.core.recovery.piece(piece, now)).rejects.toMatchObject(unavailable);
      await expect(phone.core.recovery.front('', now)).rejects.toMatchObject(unavailable);
    }
    expect((await phone.does((core) => core.recovery.open(first, now))).opens).toBe(true);
    expect((await stateOf(phone)).copy).toMatchObject({ isKeyOld: true });
    await world.turns(phone);
    expect((await stateOf(phone)).state).toBe('ready');
    await world.writes(phone, 2, [OTHER]);
    const { phone: back } = await world.comesBack(by.device, 1);
    expect(await world.read(back, 2)).toMatchObject({ lines: [OTHER] });
  });

  it('calls a front behind when a newer one was known, and unconfirmed when its writer left', async () => {
    const { world, phone, by, thief } = await robbed();
    const before = world.bytes(0);
    await thief.does((core) => core.recovery.seen(before, now));
    await world.writes(thief, 2, [OTHER]);
    await world.front(thief, 'the newest');
    await phone.does((core) => core.recovery.seen(world.bytes(0), now));
    // It goes by itself and leaves no key, so nobody who is there stands for its front.
    const left = await thief.does((core) => core.lists.remove(thief.id, now));
    await world.take(left.entry, left.copy);
    const alone = new Phone(ANN);
    await alone.start();
    const held = await hold(alone.core, 1, now);
    const back = await alone.core.recovery.restore(
      held,
      { ...world.given(by.device), gone: null },
      now,
    );
    expect(back.front).toMatchObject({
      ...{ data: 'the newest', isBehind: false },
      isUnconfirmed: true,
    });
    // The phone knew it: shown again it is the same, and the one before is behind it.
    const [same, older] = await Promise.all(
      [world.bytes(0), before].map(async (front) => {
        const turned = await phone.core.recovery.turn({ from: 1, front });
        return turned.front;
      }),
    );
    expect(same).toMatchObject({ data: 'the newest', isBehind: false, isUnconfirmed: false });
    expect(older).toMatchObject({ data: 'the chats', isBehind: true, isUnconfirmed: false });
    expect(older?.pieces).toHaveLength(2);
    // Somebody came back after it left. That entry brings a key, and a server that shows none keeps it back.
    const { copies, fronts } = world.given(by.device);
    await world.comesBack(by.device, 1);
    const last = new Phone(ANN);
    await last.start();
    const again = await last.core.recovery.restore(
      await hold(last.core, 1, now),
      { ...world.given(by.device), copies: [...copies], fronts, gone: null },
      now,
    );
    expect(again.front).toMatchObject({ isBehind: true, isUnconfirmed: false });
  });

  it('names the device that added a passkey, also with new keys and after it went', async () => {
    const { world, phone, by, thief } = await robbed();
    const touched = await touch(thief.core, 1, by, now);
    const added = thief.keep(await addPasskey(thief.core, 2, now, touched));
    await world.take(added.entry, added.copy);
    const addedBy = async () =>
      (await stateOf(phone)).passkeys.map(({ device, addedBy: one }) => [device, one]);
    const [first, second] = [by.device, added.passkey.device];
    expect(await addedBy()).toEqual([
      [first, phone.id],
      [second, thief.id],
    ]);
    const was = thief.id;
    const renewed = await thief.does((core) => core.lists.replace(now));
    await world.take(renewed.entry, renewed.copy);
    const last = thief.id;
    expect(last).not.toBe(was);
    expect((await addedBy())[1]).toEqual([second, last]);
    const away = await phone.does((core) => core.lists.remove(last, now));
    await world.take(away.entry, away.copy);
    expect(await addedBy()).toEqual([
      [first, phone.id],
      [second, last],
    ]);
  });

  it('writes a front again under a number of one that went with it', async () => {
    const { world, phone, by, thief } = await robbed();
    const { phone: second } = await world.comesBack(by.device, 1);
    const before = world.pieces.get(0);
    if (before === undefined) throw new Error('there is a front');
    await thief.does((core) => core.recovery.seen(before.bytes, now));
    await world.front(thief, 'false');
    await second.does((core) => core.recovery.seen(world.bytes(0), now));
    const made = await phone.does((core) => core.lists.remove(thief.id, now));
    await world.take(made.entry, made.copy);
    await world.opens(second);
    // The key names the front of before, and the server goes back to it.
    world.pieces.set(0, before);
    const { front } = await second.does((core) => core.recovery.seen(before.bytes, now));
    expect(front).toMatchObject({ data: 'the chats', revision: 1 });
    await world.front(second, 'new');
    expect(world.pieces.get(0)?.revision).toBe(2);
    const seen = await phone.does((core) => core.recovery.seen(world.bytes(0), now));
    expect(seen.front?.data).toBe('new');
  });

  it('takes its passkeys off without a touch, and never those of a device before', async () => {
    const { world, phone, by, thief } = await robbed();
    const touched = await touch(thief.core, 1, by, now);
    const added = thief.keep(await addPasskey(thief.core, 2, now, touched));
    await world.take(added.entry, added.copy);
    const years = now + 1_000 * DAY;
    const needed = refused('passkey_needed');
    await expect(thief.core.recovery.remove(by.device, years)).rejects.toMatchObject(needed);
    await expect(phone.core.recovery.remove(by.device, years)).rejects.toMatchObject(needed);
    const away = await phone.does((core) => core.lists.remove(thief.id, now));
    await world.take(away.entry, away.copy);
    const off = await phone.does((core) => core.recovery.remove(added.passkey.device, now));
    expect(off.view).toMatchObject({ action: 'recovery_remove', touchedBy: null });
    await world.take(off.entry, off.copy);
    expect((await stateOf(phone)).passkeys.map(({ device }) => device)).toEqual([by.device]);
  });
});

describe('people out of the copy', () => {
  it('are held against what the server shows', async () => {
    const person = async () => {
      const phone = new Phone(BEN);
      await phone.start();
      const { entry } = phone.keep(await phone.core.lists.first(now));
      phone.keep(await phone.core.lists.accepted(entry));
      const next = phone.keep(await addPasskey(phone.core, 1, now)).entry;
      const { list } = phone.keep(await phone.core.lists.accepted(next));
      return { entries: [entry, next], list };
    };
    const ben = await person();
    const other = await person();
    const noteOf = (listNumber: number, listHash: Hash) => ({
      account: BEN,
      identity: ben.list.identity,
      listNumber,
      listHash,
      firstSeen: 1_000,
      comparedAt: 2_000,
    });
    const whole = noteOf(2, ben.list.hash);
    const shown = async (note: typeof whole, entries: readonly Uint8Array[], isFormer = false) => {
      const { phone } = await World.begin();
      await phone.does((core) => core.lists.recall([note], isFormer));
      const input = { account: BEN, entries, proof: null, handle: null, now };
      return (await phone.does((core) => core.lists.learn(input))).contact;
    };
    const known = { firstSeen: 1_000, identityChangedAt: null };
    const compared = { at: 2_000, stillTrue: true };
    expect(await shown(whole, ben.entries)).toMatchObject({ ...known, compared });
    const isOver = { at: 2_000, stillTrue: false };
    expect(await shown(whole, ben.entries, true)).toMatchObject({ ...known, compared: isOver });
    const changed = { identityChangedAt: now, firstSeen: now, compared: isOver };
    expect(await shown(whole, other.entries)).toMatchObject(changed);
    const shorter = shown(whole, ben.entries.slice(0, 1));
    await expect(shorter).rejects.toMatchObject(refused('list_older'));
    await expect(shown(noteOf(2, other.list.hash), ben.entries)).rejects.toMatchObject(
      refused('list_fraud'),
    );
    await expect(shown(noteOf(0, ben.list.hash), ben.entries)).rejects.toMatchObject(
      refused('malformed'),
    );
  });
});
