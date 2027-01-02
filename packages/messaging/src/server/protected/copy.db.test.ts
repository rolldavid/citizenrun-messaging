import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PROTECTED_BYTES_MAX } from '../../protected/types.ts';
import { fakeHash } from '../../protected/testing/fake-core.ts';
import { addPasskey } from '../../protected/testing/passkeys.ts';
import type { ArchivePiece, ListAction, Uuid } from '../../protected/types.ts';
import { DAY_MS, NOW, later } from '../store/testing/world.ts';
import {
  COPIES_ASIDE_MAX,
  COPY_ASIDE_DAYS,
  COPY_BYTES_MAX,
  COPY_HOLD_SECONDS,
  COPY_KEYS_AT_ONCE,
  COPY_PIECES_AHEAD,
  COPY_PIECES_MAX,
  COPY_VERSIONS_MAX,
  dropCopies,
  holdCopyPiece,
  leaveCopiesBehind,
  readCopies,
  readCopyPieces,
  readHeldCopyPiece,
  readKeysOfCopy,
  readListOfCopy,
  removeCopyPieces,
  endPasskey,
  readCopyFronts,
  readSigningKeys,
  settleCopyPiece,
  writeCopyPieces,
} from './copy.ts';
import type { CopyIn, CopyKey, CopyReader, PieceWithData } from './copy.ts';
import { deviceLists, readDeviceList, readDevices } from './devices.ts';
import type { CheckedList, CheckedSealed, ProtectedHost } from './host.ts';
import { entryHash, fakeChecks, makeFake, readFake } from './testing/fake-checks.ts';
import type { Entry } from './testing/fake-checks.ts';
import {
  SECONDS,
  firstPhone,
  host as testHost,
  phone,
  protectedDatabase,
} from './testing/world.ts';
import type { Phone } from './testing/world.ts';

const db = protectedDatabase();
/** What these bytes are to the checks. Those of the core of tests are read as they are. */
const told = new WeakMap<Uint8Array, CheckedSealed>();
/** Devices of before that have named no key for the copy. */
const withoutKey = new Set<Uuid>();
/** Passkeys added by a device that came after the one that signs. */
const addedLater = new Set<Uuid>();
const known = (list: CheckedList): CheckedList => ({
  ...list,
  newest: { ...list.newest, addedLater: addedLater.has(list.newest.device) },
  devices: list.devices.map((one) => ({ ...one, hasCopyKey: !withoutKey.has(one.device) })),
});
const checks: ProtectedHost['checks'] = {
  ...fakeChecks,
  checkList: (...of) => known(fakeChecks.checkList(...of)),
  checkNext: (...of) => known(fakeChecks.checkNext(...of)),
  checkSealed: (state, sealed) => told.get(sealed) ?? fakeChecks.checkSealed(state, sealed),
};
const host: ProtectedHost = { ...testHost, checks };
const { addEntry, resetIdentity, replayEntry, startCopy } = deviceLists(host);
/** As the database gives them back. */
const IN_30_DAYS = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1_000);
const bytes = (...of: number[]): Uint8Array => Buffer.from(of);
const idOf = (one: Phone): Uuid => one.core.device.device;
/** Which passkey, by a number. */
const passkeyOf = (n: number) => ({ credential: bytes(9, n), sealed: bytes(8, n) });
const no = (code: string) => ({ ok: false, code });

const lastOf = async (accountId: Uuid): Promise<Entry> => {
  const list = await readDeviceList(db(), { accountId });
  return readFake<Entry>(list?.entries.at(-1) ?? bytes(), 'entry');
};
type Named = { revision: number; hash: string } | null;
type Said = {
  action: ListAction;
  device: Uuid;
  copy?: CopyIn;
  /** The front piece that the keys name. */
  front?: Named;
  passkey?: { credential: Uint8Array; sealed: Uint8Array } | null;
  by?: Uuid;
  gone?: Uuid;
  /** The passkey that was touched: the one that goes, when nothing else is said. */
  touchedBy?: Uuid | null;
  /** Of a device that signs for itself, or is let in. */
  session?: Uuid;
  /** The request of a code that it answers, and the session of whoever showed it. */
  letIn?: { request: Uuid; sessionId: Uuid };
  now?: Date;
  /** A return was this moment. Else its hour is over when the next entry comes. */
  isJustNow?: boolean;
};
const copyOf = async ({ account }: Phone): Promise<Uuid> => {
  const [copy] = await db().execute<{ id: Uuid }>(
    sql`select id from chat_copies where account_id = ${account}::uuid and state = 'current'`,
    'objects',
  );
  return copy?.id ?? randomUUID();
};
const keyHashOf = (version: number): string => fakeHash(`key ${version}`);
/** Tells the checks that this device sealed these keys, for the copy there is or for a new one. */
async function tellKeys(one: Phone, given: CopyIn, front: Named = null): Promise<void> {
  if (given === null) {
    return;
  }
  const { version, from, keys } = given;
  const copy = from === 0 ? randomUUID() : await copyOf(one);
  for (const { to, sealed } of keys) {
    const keyHash = keyHashOf(version);
    told.set(sealed, { is: 'key', copy, version, by: idOf(one), to, keyHash, front });
  }
}
async function tellPieces(one: Phone, by: Uuid, pieces: readonly PieceWithData[]): Promise<void> {
  const copy = await copyOf(one);
  for (const { number, revision, key: version, data } of pieces) {
    told.set(data, { is: 'piece', copy, version, by, number, revision });
  }
}
/** The next entry of somebody's list, as the core of tests would sign it, with what comes beside it. */
async function sign(one: Phone, said: Said) {
  const { action, device, copy = null, passkey, by, gone, session, letIn, now = NOW } = said;
  const { touchedBy = action === 'recovery_remove' && by === undefined ? device : null } = said;
  await tellKeys(one, copy, said.front);
  const last = await lastOf(one.account);
  const entry = makeFake({
    ...last,
    number: last.number + 1,
    previous: entryHash(last),
    action,
    device,
    deviceClass:
      action.startsWith('recovery_') && action !== 'recovery_replace' ? 'recovery' : 'ios',
    by: by ?? idOf(one),
    gone: gone ?? null,
    touchedBy,
    request: letIn?.request,
  } as Entry);
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      // Who comes with another key than that of a device has a session of its own.
      sessionId: session ?? (by === undefined ? one.session : randomUUID()),
      entry,
      expected: last.number,
      ...(letIn !== undefined && { letIn }),
      copy,
      passkey: passkey ?? (action === 'recovery_add' ? passkeyOf(1) : null),
      now,
    }),
  );
  if (said.isJustNow !== true) {
    await db().execute(
      sql`update chat_identities set returned_at = returned_at - interval '1 hour'
          where account_id = ${one.account}::uuid`,
    );
  }
  return added;
}
/** Keys for these, each other bytes. */
const keysFor = (version: number, ...to: Uuid[]) =>
  to.map((id, n) => ({ to: id, sealed: bytes(version, n) }));
const newCopy = (...to: Uuid[]) => ({ version: 1, from: 0, keys: keysFor(1, ...to) });
const turned = (version: number, ...to: Uuid[]) => ({
  version,
  from: version - 1,
  keys: keysFor(version, ...to),
});
const start = (one: Phone, keys = keysFor(1, idOf(one)), now = NOW) =>
  turn(one, { version: 1, from: 0, keys }, now);
/** The keys of a copy that is there, without an entry. */
const turn = async (one: Phone, copy: ReturnType<typeof turned>, now = NOW) => {
  await tellKeys(one, copy);
  return db().transaction((tx) =>
    startCopy(tx, { accountId: one.account, deviceId: idOf(one), ...copy, now }),
  );
};
/** The copies somebody can open, each with what its newest key says. */
const read = async (one: Phone, reader: CopyReader = { device: idOf(one) }, now = NOW) => {
  const copies = await readCopies(db(), { accountId: one.account, reader, now });
  return copies.map((copy) => ({ ...copy, to: copy.keys[0]?.to, sealed: copy.keys[0]?.sealed }));
};
const frontsOf = async (copyId: Uuid, upTo = 999, now = NOW) => {
  const all = { copyId, upTo, before: null, bytes: 99_999, now };
  return (await readCopyFronts(db(), all)).fronts;
};
/** The one piece with this number that counts. */
const pieceOf = async (copyId: Uuid, number: number) => {
  if (number === 0) {
    return (await frontsOf(copyId))[0];
  }
  const of = { copyId, upTo: 99, before: number + 1, limit: 1, bytes: 1 };
  return (await readCopyPieces(db(), of)).pieces.find((one) => one.number === number);
};
const byPasskey = (n = 1): CopyReader => ({
  credential: passkeyOf(n).credential,
  isRemoved: false,
});
/** The signing keys somebody gets for a passkey. */
const signingOf = ({ account: accountId }: Phone, n = 1, now = NOW) =>
  readSigningKeys(db(), { accountId, credential: passkeyOf(n).credential, now });
const byRemoved = (n = 1): CopyReader => ({ ...byPasskey(n), isRemoved: true });

const piece = (number: number, revision: number, key: number, ...data: number[]) => ({
  number,
  revision,
  key,
  data: bytes(...data),
});
const write = (one: Phone, ...pieces: PieceWithData[]) => writeBy(one, idOf(one), pieces);
const writeBy = async (one: Phone, deviceId: Uuid, pieces: readonly PieceWithData[]) => {
  await tellPieces(one, deviceId, pieces);
  return db().transaction((tx) =>
    writeCopyPieces(tx, { checks, accountId: one.account, deviceId, pieces, now: NOW }),
  );
};
const hold = async (
  one: Phone,
  of: { number: number; revision?: number; key?: number; bytes?: number; device?: Uuid },
  now = NOW,
) => {
  const id = randomUUID();
  const { number, revision = 1, key = 1, bytes: size = 300_000, device = idOf(one) } = of;
  const held = await db().transaction((tx) =>
    holdCopyPiece(tx, {
      accountId: one.account,
      deviceId: device,
      number,
      revision,
      key,
      bytes: size,
      id,
      objectKey: `copy/${id}`,
      now,
    }),
  );
  return { ...held, object: `copy/${id}` };
};
const arrived = async (
  one: Phone,
  of: { number: number; revision?: number; device?: Uuid; data?: Uint8Array },
  front: PieceWithData,
) => {
  const { number, revision = 1, device: deviceId = idOf(one) } = of;
  const by = { accountId: one.account, deviceId, number, revision };
  const held = await readHeldCopyPiece(db(), by);
  const data = of.data ?? new Uint8Array(held?.bytes ?? 0);
  await tellPieces(one, deviceId, [{ number, revision, key: 1, data }, front]);
  return db().transaction((tx) => settleCopyPiece(tx, { ...by, checks, data, front, now: NOW }));
};
const takeAway = async (one: Phone, numbers: number[], front: PieceWithData) => {
  await tellPieces(one, idOf(one), [front]);
  const by = { checks, accountId: one.account, deviceId: idOf(one) };
  return db().transaction((tx) => removeCopyPieces(tx, { ...by, numbers, front, now: NOW }));
};
const drop = async (now: Date) =>
  (await db().transaction((tx) => dropCopies(tx, { now, limit: 100 }))).objectKeys;
const reset = async (account: Uuid, copy?: (self: Uuid) => CopyIn): Promise<Phone> => {
  const anew = await phone(account);
  const keys = copy?.(idOf(anew)) ?? null;
  await tellKeys(anew, keys);
  const { entry } = await anew.core.lists.reset(SECONDS + 60);
  const done = await db().transaction((tx) =>
    resetIdentity(tx, {
      accountId: account,
      sessionId: anew.session,
      entry,
      signedInAt: NOW,
      copy: keys,
      now: NOW,
    }),
  );
  expect(done).toEqual({ ok: true });
  return anew;
};

/** Somebody with one device, one passkey and a copy with a front piece. */
async function withCopy() {
  const one = await firstPhone(db());
  const key = randomUUID();
  const copy = newCopy(idOf(one), key);
  expect(await sign(one, { action: 'recovery_add', device: key, copy })).toMatchObject({
    ok: true,
  });
  expect(await write(one, piece(0, 1, 1, 7))).toMatchObject({ ok: true });
  return { one, key };
}

beforeEach(async () => {
  await db().execute(sql`delete from chat_copy_pieces`);
  await db().execute(sql`delete from chat_copies`);
});

describe('the keys of a copy', () => {
  it('begin with the passkey, one for everybody on the list', async () => {
    const one = await firstPhone(db());
    const [key, copy] = [randomUUID(), { version: 1, from: 0 }];
    const add = (given: CopyIn) => sign(one, { action: 'recovery_add', device: key, copy: given });
    for (const keys of [
      keysFor(1, idOf(one)),
      keysFor(1, idOf(one), randomUUID()),
      keysFor(1, idOf(one), idOf(one)),
      keysFor(1, idOf(one), key, randomUUID()),
      [{ to: idOf(one), sealed: bytes() }, ...keysFor(1, key)],
      [
        { to: idOf(one), sealed: new Uint8Array(PROTECTED_BYTES_MAX.copyKey + 1) },
        ...keysFor(1, key),
      ],
    ]) {
      expect(await add({ ...copy, keys })).toEqual(no('copy_invalid'));
    }
    const keys = keysFor(1, idOf(one), key);
    expect(await add({ version: 2, from: 1, keys })).toEqual(no('copy_moved'));
    // Nothing of a refused one was kept.
    expect((await lastOf(one.account)).number).toBe(1);
    expect(await read(one)).toEqual([]);

    expect(await add({ ...copy, keys })).toEqual({ ok: true, number: 2 });
    const none = { front: null, highest: null };
    const common = { version: 1, highest: 0, revisions: none, asideUntil: null };
    expect(await read(one)).toMatchObject([{ ...common, sealed: bytes(1, 0), to: idOf(one) }]);
    expect(await read(one, byPasskey())).toMatchObject([
      { ...common, sealed: bytes(1, 1), to: key },
    ]);
    expect(await read(one, byPasskey(2))).toEqual([]);
    expect(await read(one, { device: randomUUID() })).toEqual([]);
  });

  it('come with a passkey that says which it is, and only then', async () => {
    const one = await firstPhone(db());
    const device = randomUUID();
    const add = (passkey: { credential: Uint8Array; sealed: Uint8Array }) =>
      sign(one, { action: 'recovery_add', device, passkey });
    const good = passkeyOf(1);
    for (const wrong of [
      { ...good, credential: bytes() },
      { ...good, credential: new Uint8Array(1_024) },
      { ...good, sealed: bytes() },
      { ...good, sealed: new Uint8Array(8 * 1_024 + 1) },
    ]) {
      expect(await add(wrong)).toEqual(no('list_invalid'));
    }
    const { account: accountId, session: sessionId } = one;
    const last = await lastOf(accountId);
    const next = { ...last, number: 2, previous: entryHash(last), device } as Entry;
    const given = { accountId, sessionId, expected: 1, now: NOW };
    const without = makeFake({ ...next, action: 'recovery_add', deviceClass: 'recovery' } as Entry);
    const other = makeFake({ ...next, action: 'replace' } as Entry);
    const hand = (entry: Uint8Array, passkey: typeof good | null) =>
      db().transaction((tx) => addEntry(tx, { ...given, entry, passkey }));
    expect(await hand(without, null)).toEqual(no('list_invalid'));
    expect(await hand(other, good)).toEqual(no('list_invalid'));
    expect(await add(good)).toMatchObject({ ok: true });
  });

  it('change with everybody who goes, and who went gets nothing more', async () => {
    const { one, key } = await withCopy();
    const [tablet, second] = [randomUUID(), randomUUID()];
    // The passkey lets a tablet in, which gets its key with the same entry.
    const forNew = (to: Uuid): CopyIn => ({ version: 1, from: 1, keys: keysFor(5, to) });
    const add = { action: 'add', device: tablet, by: key } as const;
    expect(await sign(one, { ...add, copy: forNew(tablet) })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toMatchObject([{ sealed: bytes(5, 0) }]);
    const add2 = { action: 'recovery_add', device: second, passkey: passkeyOf(2) } as const;
    expect(await sign(one, { ...add2, copy: forNew(second) })).toMatchObject({ ok: true });
    expect(await read(one, byPasskey(2))).toMatchObject([{ keys: [{ to: second }] }]);

    // A device goes, with a new key for all who stay.
    const goes = { action: 'remove', device: tablet } as const;
    const stay = [idOf(one), key, second];
    expect(await sign(one, { ...goes, copy: turned(2, ...stay) })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: 2, sealed: bytes(2, 0) }]);
    // The passkeys keep their signing keys, which nobody could make again.
    expect(await read(one, byPasskey())).toMatchObject([{ sealed: bytes(2, 1) }]);
    const signing = { id: key, sealed: passkeyOf(1).sealed, until: null };
    expect(await signingOf(one)).toEqual([signing]);
  });

  it('that do not fit hold up nobody who takes a device off or comes back', async () => {
    const { one, key } = await withCopy();
    const [tablet, stay] = [randomUUID(), [idOf(one), key]];
    let version = 1;
    const isTakenWithout = async (said: Said, device: Uuid) => {
      expect(await sign(one, said)).toMatchObject({ ok: true });
      // Nothing of the keys that came is there, and there are others before anybody writes.
      expect(await read(one)).toMatchObject([
        { version, isDue: true, keys: [{ sealed: bytes(version, 0) }] },
      ]);
      expect(await read(one, { device })).toEqual([]);
    };
    const wrongForGoers = (): CopyIn[] => [
      newCopy(...stay),
      { version, from: version, keys: keysFor(77, idOf(one)) },
      { ...turned(version + 1), keys: keysFor(77, ...stay, tablet) },
      { ...turned(version + 1), keys: keysFor(77, idOf(one)) },
      { ...turned(version + 2), keys: keysFor(77, ...stay) },
    ];
    for (const n of wrongForGoers().keys()) {
      const add = { action: 'add', device: randomUUID(), by: key } as const;
      const comes = { version: version + 1, from: version + 1, keys: keysFor(77, add.device) };
      await isTakenWithout({ ...add, copy: comes }, add.device);
      expect(await turn(one, turned((version += 1), ...stay, add.device))).toEqual({ ok: true });
      expect(await read(one, { device: add.device })).toHaveLength(1);
      const goes = { action: 'remove', device: add.device } as const;
      await isTakenWithout({ ...goes, copy: wrongForGoers()[n] ?? null }, add.device);
      expect(await turn(one, turned((version += 1), ...stay))).toEqual({ ok: true });
    }
    // Whoever only adds something can do that once more.
    const second = { action: 'recovery_add', device: tablet, passkey: passkeyOf(2) } as const;
    const wrong = { version, from: version, keys: keysFor(77, randomUUID()) };
    expect(await sign(one, { ...second, copy: wrong })).toEqual(no('copy_invalid'));
  });

  it('change when a device comes in the place of another, or gets new keys', async () => {
    const { one, key } = await withCopy();
    const [comer, anew] = [randomUUID(), randomUUID()];
    const swap = {
      action: 'recovery_replace',
      device: comer,
      by: key,
      gone: idOf(one),
    } as const;
    expect(await sign(one, { ...swap, copy: turned(2, comer, key) })).toMatchObject({ ok: true });
    expect(await read(one)).toEqual([]);
    expect(await read(one, { device: comer })).toMatchObject([{ version: 2 }]);
    // `replace` is signed by the old key of the same device.
    const renew = { action: 'replace', device: anew, by: comer } as const;
    expect(await sign(one, { ...renew, copy: turned(3, key, anew) })).toMatchObject({ ok: true });
    expect(await read(one, { device: comer })).toEqual([]);
    expect(await read(one, { device: anew })).toMatchObject([{ version: 3 }]);
  });

  it('that others took the place of are kept for a passkey, and for no device', async () => {
    const { one, key } = await withCopy();
    const [tablet, second] = [randomUUID(), randomUUID()];
    await sign(one, { action: 'add', device: tablet, by: key });
    // A device takes the tablet off, and gives the passkey a key that opens nothing.
    const keys = [...keysFor(2, idOf(one)), { to: key, sealed: bytes(66) }];
    const copy = { version: 2, from: 1, keys };
    await sign(one, { action: 'remove', device: tablet, copy });
    await write(one, piece(1, 1, 2, 5), piece(0, 2, 2, 8));
    const now = { version: 2, sealed: bytes(66), until: null };
    const before = { version: 1, sealed: bytes(1, 1), until: IN_30_DAYS };
    const [mine] = await read(one, byPasskey());
    // The one of before has no end while the passkey is on the list.
    expect(mine).toMatchObject({ keys: [now, { ...before, until: null }] });
    expect(await read(one)).toMatchObject([{ keys: [{ version: 2, until: null }] }]);
    // Each key has the last front that was written with it.
    const dataOf = async (upTo: number, at = NOW) =>
      (await frontsOf(mine?.id ?? '', upTo, at)).map(({ revision, data }) => [revision, data]);
    expect(await dataOf(2)).toEqual([
      [2, bytes(8)],
      [1, bytes(7)],
    ]);
    expect(await dataOf(1)).toEqual([[1, bytes(7)]]);

    // One of two passkeys goes. It opens what there was, and nothing that comes after.
    const add = { action: 'recovery_add', device: second, passkey: passkeyOf(2) } as const;
    await sign(one, { ...add, copy: { version: 2, from: 2, keys: keysFor(2, second) } });
    const less = { action: 'recovery_remove', device: key } as const;
    const left = turned(3, idOf(one), second);
    expect(await sign(one, { ...less, copy: left })).toMatchObject({ ok: true });
    for (const reader of [byPasskey(), byRemoved()]) {
      expect(await read(one, reader)).toMatchObject([
        { keys: [{ version: 2, until: IN_30_DAYS }, before] },
      ]);
      expect(await signingOf(one)).toMatchObject([{ id: key, until: IN_30_DAYS }]);
      expect(await signingOf(one, 1, IN_30_DAYS)).toEqual([]);
      expect(await read(one, reader, IN_30_DAYS)).toEqual([]);
    }
    await write(one, piece(2, 1, 3, 6), piece(0, 3, 3, 9));
    const copyId = mine?.id ?? '';
    const page = { copyId, before: 9, limit: 9, bytes: 99 };
    const numbers = async (upTo: number) =>
      (await readCopyPieces(db(), { ...page, upTo })).pieces.map(({ number }) => number);
    expect([await numbers(2), await numbers(3)]).toEqual([[1], [2, 1]]);

    // After their time the keys of the one that went go, with the fronts nobody else has a key for.
    await drop(IN_30_DAYS);
    const seen = await read(one, byPasskey(2));
    expect(seen).toMatchObject([
      { keys: [{ version: 3 }, { version: 2, until: null }], asideUntil: null },
    ]);
    expect(await dataOf(3, IN_30_DAYS)).toEqual([
      [3, bytes(9)],
      [2, bytes(8)],
    ]);
    expect(await signingOf(one, 1, IN_30_DAYS)).toEqual([]);
    expect(await db().$count(sql`chat_copy_keys where copy_id = ${copyId}::uuid`)).toBe(3);
  });

  it('of before stay as long as the passkey is on the list, each with its front', async () => {
    const { one, key } = await withCopy();
    await turn(one, turned(2, idOf(one), key));
    await write(one, piece(0, 2, 2, 8));
    const late = new Date(IN_30_DAYS.getTime() * 2);
    await drop(late);
    const [mine] = await read(one, byPasskey(), late);
    const before = { version: 1, sealed: bytes(1, 1), until: null };
    expect(mine?.keys).toMatchObject([{ version: 2 }, before]);
    const fronts = await frontsOf(mine?.id ?? '', 2, late);
    expect(fronts.map(({ data }) => data)).toEqual([bytes(8), bytes(7)]);
  });

  it('come a few at a time until all are given, and so do the fronts of before', async () => {
    const { one, key } = await withCopy();
    const last = 9;
    for (let version = 2; version <= last; version += 1) {
      expect(await turn(one, turned(version, idOf(one), key))).toEqual({ ok: true });
      expect(await write(one, piece(0, version, version, version))).toMatchObject({ ok: true });
    }
    const [copy] = await read(one, byPasskey());
    const versions = Array.from({ length: last }, (_, n) => last - n);
    const mine = { accountId: one.account, copyId: copy?.id ?? '', reader: byPasskey(), now: NOW };
    expect(copy?.keys.map(({ version }) => version)).toEqual(versions.slice(0, COPY_KEYS_AT_ONCE));
    expect(copy?.moreKeys).toBe(true);
    const before = last - COPY_KEYS_AT_ONCE + 1;
    const rest = await readKeysOfCopy(db(), { ...mine, before });
    expect(rest.keys.map(({ version }) => version)).toEqual(versions.slice(COPY_KEYS_AT_ONCE));
    expect([rest.keys.at(-1)?.sealed, rest.more]).toEqual([bytes(1, 1), false]);
    const strange = { ...mine, reader: byPasskey(2), before };
    expect(await readKeysOfCopy(db(), strange)).toEqual({ keys: [], more: false });
    const of = { copyId: copy?.id ?? '', upTo: last, now: NOW };
    const page = async (before: number | null, most: number) => {
      const { fronts, more } = await readCopyFronts(db(), { ...of, before, bytes: most });
      return [fronts.map(({ key: version }) => version), more];
    };
    expect(await page(null, 99)).toEqual([versions, false]);
    expect(await page(null, 2)).toEqual([[9, 8], true]);
    expect(await page(8, 0)).toEqual([[7], true]);
    expect(await page(2, 0)).toEqual([[1], false]);
    // The next version alone, and for everybody on the list.
    for (const version of [last, last + 2]) {
      expect(await turn(one, turned(version, idOf(one), key))).toEqual(no('copy_moved'));
    }
    expect(await turn(one, turned(last + 1, idOf(one)))).toEqual(no('copy_invalid'));
  });

  it('keep the last front written with each, also when a piece is taken away after a new one', async () => {
    const { one, key } = await withCopy();
    await write(one, piece(1, 1, 1, 5), piece(0, 2, 1, 7));
    const [{ id: copyId } = { id: '' }] = await read(one);
    await turn(one, turned(2, idOf(one), key));
    expect(await takeAway(one, [1], piece(0, 3, 2, 8))).toEqual({ ok: true });
    expect(await frontsOf(copyId)).toMatchObject([
      { key: 2, revision: 3, data: bytes(8) },
      { key: 1, revision: 2, data: bytes(7) },
    ]);
    expect(await pieceOf(copyId, 1)).toBeUndefined();
  });

  it('find the front of each device, and leave one behind that nobody goes by', async () => {
    const { one, key } = await withCopy();
    const [tablet, session] = [randomUUID(), randomUUID()];
    const copy = { version: 1, from: 1, keys: keysFor(5, tablet) };
    await sign(one, { action: 'add', device: tablet, by: key, copy, session });
    await write(one, piece(1, 1, 1, 5), piece(0, 2, 1, 6));
    const [{ id: copyId } = { id: '' }] = await read(one);
    const dataOf = async () => (await frontsOf(copyId)).map(({ data }) => data?.[0]);
    // The tablet writes nothing true, as often as it likes: only its own last one goes for that.
    await writeBy(one, tablet, [piece(0, 3, 1, 66)]);
    await writeBy(one, tablet, [piece(0, 4, 1, 67)]);
    expect(await dataOf()).toEqual([67, 6]);
    await write(one, piece(0, 5, 1, 7));
    expect(await dataOf()).toEqual([7, 67]);
    await writeBy(one, tablet, [piece(0, 6, 1, 68)]);
    expect(await dataOf()).toEqual([68, 7]);

    const off = { action: 'remove', device: tablet } as const;
    const front = { revision: 5, hash: fakeChecks.hashOf(bytes(7)) };
    const stay = [idOf(one), key];
    expect(await sign(one, { ...off, copy: turned(2, ...stay), front })).toMatchObject({
      ok: true,
    });
    // The one that the new keys name counts again, and the next one stands after it.
    expect(await dataOf()).toEqual([7, 68]);
    expect(await read(one)).toMatchObject([{ revisions: { front: 5 } }]);
    const [{ size } = { size: 0 }] = await db().execute<{ size: number }>(
      sql`select bytes::int as size from chat_copies where id = ${copyId}::uuid`,
      'objects',
    );
    expect(size).toBe(2);
    expect(await write(one, piece(0, 6, 2, 8))).toMatchObject({ ok: true });
    expect(await dataOf()).toEqual([8, 68, 7]);
  });

  it('leave the front of somebody who goes where they name it, and else none there', async () => {
    const [one, key] = [await firstPhone(db()), randomUUID()];
    const stay = [idOf(one), key];
    await sign(one, { action: 'recovery_add', device: key, copy: newCopy(...stay) });
    const [{ id: copyId } = { id: '' }] = await read(one);
    const dataOf = async () => (await frontsOf(copyId)).map(({ data }) => data?.[0]);
    const comesAndWrites = async (version: number, revision: number, data: number) => {
      const [device, session] = [randomUUID(), randomUUID()];
      const copy = { version, from: version, keys: keysFor(5, device) };
      await sign(one, { action: 'add', device, by: key, copy, session });
      expect(await writeBy(one, device, [piece(0, revision, version, data)])).toMatchObject({
        ok: true,
      });
      return { action: 'remove', device } as const;
    };
    const first = await comesAndWrites(1, 1, 66);
    const front = { revision: 1, hash: fakeChecks.hashOf(bytes(66)) };
    await sign(one, { ...first, copy: turned(2, ...stay), front });
    expect(await read(one)).toMatchObject([{ revisions: { front: 1 } }]);
    // Without keys nothing is said about it; the ones that follow say it.
    await sign(one, await comesAndWrites(2, 2, 67));
    expect(await read(one)).toMatchObject([{ isDue: true, revisions: { front: 2 } }]);
    expect(await turn(one, turned(3, ...stay))).toEqual({ ok: true });
    expect(await read(one)).toMatchObject([{ revisions: { front: null } }]);
    expect(await dataOf()).toEqual([67, 66]);
    expect(await write(one, piece(0, 1, 3, 8))).toMatchObject({ ok: true });
    expect(await dataOf()).toEqual([8, 67, 66]);
  });

  it('have an end, and an entry goes on without them', async () => {
    const { one, key } = await withCopy();
    const tablet = randomUUID();
    await sign(one, { action: 'add', device: tablet, by: key });
    await db().execute(sql`update chat_copies set version = ${COPY_VERSIONS_MAX}`);
    const all = [idOf(one), key, tablet];
    expect(await turn(one, turned(COPY_VERSIONS_MAX + 1, ...all))).toEqual(no('copy_moved'));
    const off = { action: 'remove', device: tablet } as const;
    const copy = turned(COPY_VERSIONS_MAX + 1, idOf(one), key);
    expect(await sign(one, { ...off, copy })).toMatchObject({ ok: true });
    // Whoever went has nothing more of it, and nothing is written that they could open.
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: COPY_VERSIONS_MAX, isDue: true }]);
    const next = [piece(1, 2, COPY_VERSIONS_MAX), piece(0, 2, COPY_VERSIONS_MAX)];
    expect(await write(one, ...next)).toMatchObject(no('copy_missing'));
  });

  it('go on in a new copy after the last one, with the full one set aside', async () => {
    const { one, key } = await withCopy();
    await write(one, piece(1, 1, 1, 5), piece(0, 2, 1, 7));
    const [full] = await read(one);
    // Not a version sooner.
    await db().execute(sql`update chat_copies set version = ${COPY_VERSIONS_MAX - 1}`);
    expect(await turn(one, newCopy(idOf(one), key))).toEqual(no('copy_moved'));
    await db().execute(sql`update chat_copies set version = ${COPY_VERSIONS_MAX}`);
    expect(await turn(one, newCopy(idOf(one)))).toEqual(no('copy_invalid'));
    expect(await turn(one, newCopy(idOf(one), key))).toEqual({ ok: true });
    const [now, ...others] = await read(one);
    expect(now).toMatchObject({ version: 1, highest: 0, isDue: false, asideUntil: null });
    expect([now?.id === full?.id, others]).toEqual([false, []]);
    expect(await write(one, piece(1, 1, 1, 5), piece(0, 1, 1, 9))).toMatchObject({
      ok: true,
    });
    // The passkey opens both for thirty days, and then the new one.
    expect(await read(one, byPasskey())).toMatchObject([
      { id: now?.id, asideUntil: null },
      { id: full?.id, highest: 1, asideUntil: IN_30_DAYS, keys: [{ version: 1 }] },
    ]);
    expect(await frontsOf(full?.id ?? '')).toMatchObject([{ data: bytes(7) }]);
    expect(await read(one, byPasskey(), IN_30_DAYS)).toMatchObject([{ id: now?.id }]);
  });

  it('are none for a device that came onto the list before there was a copy', async () => {
    const one = await firstPhone(db());
    const [tablet, key, next] = [randomUUID(), randomUUID(), randomUUID()];
    withoutKey.add(tablet);
    await sign(one, { action: 'recovery_add', device: randomUUID(), passkey: passkeyOf(2) });
    const by = (await lastOf(one.account)).device;
    await sign(one, { action: 'add', device: tablet, by });
    const add = { action: 'recovery_add', device: key } as const;
    const everybody = [idOf(one), by, key];
    expect(await sign(one, { ...add, copy: newCopy(...everybody, tablet) })).toEqual(
      no('copy_invalid'),
    );
    expect(await sign(one, { ...add, copy: newCopy(...everybody) })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    // Nor when the key is turned, and whoever has none leaves nothing due.
    expect(await turn(one, turned(2, ...everybody, tablet))).toEqual(no('copy_invalid'));
    expect(await turn(one, turned(2, ...everybody))).toEqual({ ok: true });
    expect(await sign(one, { action: 'remove', device: tablet })).toMatchObject({ ok: true });
    expect(await read(one)).toMatchObject([{ version: 2, isDue: false }]);
    // Another such one comes with no key.
    withoutKey.add(next);
    const comes = { action: 'add', device: next, by } as const;
    const same = { version: 2, from: 2 };
    expect(await sign(one, { ...comes, copy: { ...same, keys: [] } })).toMatchObject({ ok: true });
    expect(await read(one)).toMatchObject([{ version: 2, isDue: false }]);
  });

  it('are not made by whoever leaves, and nothing is written before there are new ones', async () => {
    const { one, key } = await withCopy();
    const [tablet, session] = [randomUUID(), randomUUID()];
    const copy = { version: 1, from: 1, keys: keysFor(5, tablet) };
    await sign(one, { action: 'add', device: tablet, by: key, copy, session });
    const leave = { action: 'remove', device: tablet, by: tablet, session } as const;
    const turnedByIt = turned(2, idOf(one), key);
    await hold(one, { number: 1 });
    expect(await sign(one, { ...leave, copy: turnedByIt })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: 1, isDue: true, sealed: bytes(1, 0) }]);

    const due = { ...no('copy_missing'), state: { version: 1, isDue: true } };
    const front = piece(0, 2, 1, 2);
    expect(await write(one, front)).toMatchObject(due);
    expect(await hold(one, { number: 1 })).toMatchObject(due);
    expect(await arrived(one, { number: 1 }, front)).toMatchObject(due);
    expect(await takeAway(one, [1], front)).toMatchObject(due);
    expect(await turn(one, turned(2, idOf(one), key))).toEqual({ ok: true });
    expect(await read(one)).toMatchObject([{ version: 2, isDue: false }]);
    expect(await write(one, piece(0, 2, 2, 2))).toMatchObject({ ok: true });
  });

  it('hold up no entry: without new ones whoever goes has none, and the copy is due', async () => {
    const { one, key } = await withCopy();
    const [tablet, comer] = [randomUUID(), randomUUID()];
    const copy = { version: 1, from: 1, keys: keysFor(5, tablet) };
    await sign(one, { action: 'add', device: tablet, by: key, copy });
    expect(await sign(one, { action: 'remove', device: tablet })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ isDue: true }]);
    // Who comes in the place of another may get the key of now, and the one who goes has it no more.
    await turn(one, turned(2, idOf(one), key));
    const swap = { action: 'recovery_replace', device: comer, by: key, gone: idOf(one) } as const;
    const one2 = { version: 2, from: 2, keys: keysFor(6, comer) };
    expect(await sign(one, { ...swap, copy: one2 })).toMatchObject({ ok: true });
    expect(await read(one)).toEqual([]);
    expect(await read(one, { device: comer })).toMatchObject([{ version: 2, isDue: true }]);
  });

  it('are due where somebody comes without one, and the next ones are for that device too', async () => {
    const { one, key } = await withCopy();
    const comer = randomUUID();
    expect(await sign(one, { action: 'add', device: comer, by: key })).toMatchObject({ ok: true });
    expect(await read(one, { device: comer })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: 1, isDue: true }]);
    expect(await write(one, piece(0, 2, 1, 2))).toMatchObject(no('copy_missing'));
    expect(await turn(one, turned(2, idOf(one), key, comer))).toEqual({ ok: true });
    expect(await read(one, { device: comer })).toMatchObject([{ version: 2, isDue: false }]);
  });

  it('are never those of now for a removed passkey, whatever is sealed to it', async () => {
    const { one, key } = await withCopy();
    // The seal is there, and it is not what holds it back.
    expect(await read(one, byPasskey())).toMatchObject([{ to: key, asideUntil: null }]);
    expect(await read(one, byRemoved())).toEqual([]);
    const end = (n: number) =>
      db().transaction((tx) =>
        endPasskey(tx, { accountId: one.account, credential: passkeyOf(n).credential, now: NOW }),
      );
    await end(2);
    expect(await read(one)).toMatchObject([{ isDue: false }]);
    // Removed with a sign-in alone: it opens what is there now, and nothing that comes after.
    await end(1);
    expect(await read(one)).toMatchObject([{ version: 1, isDue: true }]);
    expect(await write(one, piece(0, 2, 1, 2))).toMatchObject(no('copy_missing'));
    const before = { version: 1, to: key, sealed: bytes(1, 1), until: IN_30_DAYS };
    expect(await read(one, byRemoved())).toMatchObject([{ keys: [before] }]);
    // It is on the list still, so the next key is sealed to it too.
    expect(await turn(one, turned(2, idOf(one), key))).toEqual({ ok: true });
    expect(await read(one, byRemoved())).toMatchObject([{ keys: [before] }]);
    // Nor does it get that one when another one has its place.
    const later = new Date(NOW.getTime() + 1_000);
    expect(await turn(one, turned(3, idOf(one), key), later)).toEqual({ ok: true });
    expect(await read(one, byRemoved())).toMatchObject([{ keys: [before] }]);
    expect((await read(one, byRemoved()))[0]?.keys).toHaveLength(1);
    expect(await read(one, byRemoved(), IN_30_DAYS)).toEqual([]);

    // Once the copy is set aside it opens that too.
    await write(one, piece(0, 2, 3, 2));
    await sign(one, { action: 'recovery_remove', device: key });
    expect(await read(one, byRemoved())).toMatchObject([
      { asideUntil: IN_30_DAYS, keys: [{ version: 3, until: null }, { version: 2 }, before] },
    ]);
  });

  it('set aside with one passkey after another push out none that was set aside before', async () => {
    const { one, key } = await withCopy();
    const [first] = await read(one, byPasskey());
    let last = key;
    for (let n = 1; n <= COPIES_ASIDE_MAX; n += 1) {
      const off = { action: 'recovery_remove', device: last } as const;
      expect(await sign(one, off), String(n)).toMatchObject({ ok: true });
      last = randomUUID();
      const add = { action: 'recovery_add', device: last, passkey: passkeyOf(n + 1) } as const;
      const began = await sign(one, { ...add, copy: newCopy(idOf(one), last) });
      if (n === COPIES_ASIDE_MAX) {
        expect(began).toEqual(no('copy_full'));
        expect(await sign(one, add)).toMatchObject({ ok: true });
      } else {
        expect(began).toMatchObject({ ok: true });
        expect(await write(one, piece(0, 1, 1, n))).toMatchObject({ ok: true });
      }
    }
    expect(await read(one, byPasskey())).toMatchObject([{ id: first?.id, asideUntil: IN_30_DAYS }]);
    expect(await pieceOf(first?.id ?? '', 0)).toMatchObject({ data: bytes(7) });
    const all = keysFor(1, idOf(one), last);
    expect(await start(one, all)).toEqual(no('copy_full'));
    expect(await start(one, all, IN_30_DAYS)).toEqual({ ok: true });
  });

  it('begin only while recovery is open, and follow the list all the same', async () => {
    const { one, key } = await withCopy();
    const tablet = randomUUID();
    await sign(one, { action: 'add', device: tablet, by: key });
    const other = await firstPhone(db());
    await db().execute(
      sql`insert into test_switches (key, enabled) values ('protected_recovery_open', false)`,
    );
    try {
      expect(await start(other)).toEqual(no('protected_paused'));
      const goes = { action: 'remove', device: tablet } as const;
      const copy = turned(2, idOf(one), key);
      expect(await sign(one, { ...goes, copy })).toMatchObject({ ok: true });
    } finally {
      await db().execute(sql`delete from test_switches where key = 'protected_recovery_open'`);
    }
    expect(await start(other)).toEqual({ ok: true });
  });
});

describe('a copy that is given up', () => {
  it('stays for thirty days after a fresh start, for the passkey and with its list', async () => {
    const { one, key } = await withCopy();
    const before = await readDeviceList(db(), { accountId: one.account });
    const anew = await reset(one.account, (self) => newCopy(self));
    // The new device has its own copy, and hears nothing of the old one.
    expect(await read(anew)).toMatchObject([{ to: idOf(anew), highest: 0, asideUntil: null }]);
    const [old, ...more] = await read(anew, byPasskey());
    expect(more).toEqual([]);
    expect(old).toMatchObject({
      to: key,
      identity: before?.identity,
      asideUntil: later(COPY_ASIDE_DAYS * DAY_MS),
    });
    const copyId = old?.id ?? '';
    expect(await readListOfCopy(db(), copyId)).toEqual(before?.entries);
    expect(await pieceOf(copyId, 0)).toMatchObject({ data: bytes(7) });

    const over = later(COPY_ASIDE_DAYS * DAY_MS);
    expect(await read(anew, byPasskey(), later(COPY_ASIDE_DAYS * DAY_MS - 1))).toHaveLength(1);
    expect(await read(anew, byPasskey(), over)).toEqual([]);
    await drop(later(COPY_ASIDE_DAYS * DAY_MS - 1));
    expect(await read(anew, byPasskey())).toHaveLength(1);
    await drop(over);
    expect(await read(anew, byPasskey())).toEqual([]);
    expect(await db().$count(sql`chat_passkey_keys where account_id = ${one.account}::uuid`)).toBe(
      0,
    );
    expect(await db().$count(sql`chat_copy_pieces`)).toBe(0);
    expect(await read(anew)).toHaveLength(1);
  });

  it('stays after the last passkey goes, and is written to no more', async () => {
    const { one, key } = await withCopy();
    await hold(one, { number: 1 });
    expect(await sign(one, { action: 'recovery_remove', device: key })).toMatchObject({ ok: true });
    expect(await read(one)).toEqual([]);
    expect(await read(one, byPasskey())).toHaveLength(1);
    expect(await signingOf(one)).toMatchObject([{ sealed: passkeyOf(1).sealed }]);
    expect(await write(one, piece(0, 2, 1, 1))).toMatchObject({
      ...no('copy_moved'),
      state: null,
    });
    expect(await arrived(one, { number: 1 }, piece(0, 2, 1, 1))).toMatchObject(no('copy_moved'));
    // What was only on its way goes with the next clean-up.
    expect(await drop(NOW)).toHaveLength(1);
  });

  it('is kept only where a passkey opens it', async () => {
    const one = await firstPhone(db());
    await start(one);
    await write(one, piece(0, 1, 1, 1));
    await reset(one.account);
    expect(await db().$count(sql`chat_copies where account_id = ${one.account}::uuid`)).toBe(0);
  });

  it('is not pushed out by starting over again and again, and leaves room for a new one', async () => {
    const { one } = await withCopy();
    let last = one;
    for (let n = 1; n <= COPIES_ASIDE_MAX; n += 1) {
      last = await reset(one.account, (self) => newCopy(self));
      expect(await write(last, piece(0, 1, 1, n))).toMatchObject({ ok: true });
    }
    // Without a passkey nobody could open those that came after, so they take no place.
    expect(await read(last, byPasskey())).toMatchObject([{ asideUntil: IN_30_DAYS }]);
  });

  it('goes with the account, and its objects with the next clean-up', async () => {
    const { one } = await withCopy();
    const { object } = await hold(one, { number: 1 });
    await arrived(one, { number: 1 }, piece(0, 2, 1, 1));
    await db().execute(sql`delete from users where id = ${one.account}::uuid`);
    for (const table of ['chat_copies', 'chat_passkey_keys']) {
      const left = sql`${sql.raw(table)} where account_id = ${one.account}::uuid`;
      expect(await db().$count(left), table).toBe(0);
    }
    expect(await drop(NOW)).toEqual([object]);
    expect(await db().$count(sql`chat_copy_pieces`)).toBe(0);
  });
});

describe('the pieces of a copy', () => {
  it('are stored together or not at all, and the slower of two hears what is there', async () => {
    const { one } = await withCopy();
    expect(await write(one, piece(1, 1, 1, 1, 1), piece(0, 2, 1, 2))).toEqual({
      ok: true,
      added: 2,
      replaced: 0,
      bytes: 3,
    });
    const moved = {
      ...no('copy_moved'),
      state: { version: 1, highest: 1, isDue: false, revisions: { front: 2, highest: 1 } },
    };
    for (const pieces of [
      // Another revision, a number too far on, another key, one twice.
      [piece(2, 1, 1, 3), piece(0, 2, 1, 4)],
      [piece(3, 1, 1, 3), piece(0, 3, 1, 4)],
      [piece(2, 1, 2, 3), piece(0, 3, 1, 4)],
      [piece(2, 1, 1, 3), piece(2, 1, 1, 3), piece(0, 3, 1, 4)],
    ]) {
      expect(await write(one, ...pieces)).toEqual(moved);
    }
    const [copy] = await read(one);
    expect(copy).toMatchObject({ highest: 1, revisions: { front: 2, highest: 1 } });
    // The same once more is a request whose answer was lost: it is taken, and counted as nothing.
    expect(await write(one, piece(1, 1, 1, 1, 1), piece(0, 2, 1, 2))).toEqual({
      ok: true,
      added: 0,
      replaced: 0,
      bytes: 0,
    });
  });

  it('go only with the front that names them, which may come alone', async () => {
    const { one } = await withCopy();
    const stored = () =>
      db().execute<{ number: number; revision: number; data: Uint8Array }>(
        sql`select number, revision, data from chat_copy_pieces where state = 'stored' order by number`,
        'objects',
      );
    await write(one, piece(1, 1, 1, 11), piece(0, 2, 1, 2));
    const before = [await stored(), await read(one)];
    // A new one, one in the place of another, and both.
    for (const pieces of [
      [piece(2, 1, 1, 21)],
      [piece(1, 2, 1, 12)],
      [piece(1, 2, 1, 12), piece(2, 1, 1, 21)],
    ]) {
      expect(await write(one, ...pieces)).toEqual({ ...no('copy_invalid'), state: null });
      expect([await stored(), await read(one)]).toEqual(before);
    }
    expect(await write(one)).toMatchObject(no('copy_invalid'));
    expect(await write(one, piece(0, 3, 1, 3))).toMatchObject({ ok: true, added: 1 });
    expect(await write(one, piece(1, 2, 1, 12), piece(0, 4, 1, 4))).toMatchObject({ ok: true });
    expect(await stored()).toEqual([
      { number: 0, revision: 4, data: bytes(4) },
      { number: 1, revision: 2, data: bytes(12) },
    ]);
  });

  it('are replaced so that nothing of the one before is left', async () => {
    const { one } = await withCopy();
    await write(one, piece(1, 1, 1, 11, 12, 13), piece(2, 1, 1, 21), piece(0, 2, 1, 2));
    expect(await write(one, piece(1, 2, 1, 14), piece(0, 3, 1, 3))).toEqual({
      ok: true,
      added: 1,
      replaced: 1,
      bytes: 2,
    });
    const rows = await db().execute<{ number: number; data: Uint8Array }>(
      sql`select number, data from chat_copy_pieces order by number`,
      'objects',
    );
    expect(rows).toEqual([
      { number: 0, data: bytes(3) },
      { number: 1, data: bytes(14) },
      { number: 2, data: bytes(21) },
    ]);
    const [size] = await db().execute<{ bytes: string }>(
      sql`select bytes::text from chat_copies`,
      'objects',
    );
    expect(size).toEqual({ bytes: '3' });
  });

  it('that are large count only once they arrived, together with the front', async () => {
    const { one } = await withCopy();
    await write(one, piece(1, 1, 1, 1), piece(0, 2, 1, 2));
    const [{ id: copyId } = { id: '' }] = await read(one);
    const { object, ...held } = await hold(one, { number: 1, revision: 2, bytes: 100_000 });
    expect(held).toEqual({ ok: true, added: 1, replaced: 0, bytes: 100_000 });
    const by = { accountId: one.account, deviceId: idOf(one), number: 1, revision: 2 };
    expect(await readHeldCopyPiece(db(), by)).toEqual({ objectKey: object, bytes: 100_000 });
    expect(await readHeldCopyPiece(db(), { ...by, deviceId: randomUUID() })).toBeNull();
    expect(await pieceOf(copyId, 1)).toMatchObject({ data: bytes(1) });
    // With a front that is not the next one nothing changes.
    const late = await arrived(one, { number: 1, revision: 2 }, piece(0, 2, 1, 9));
    expect(late).toMatchObject(no('copy_moved'));
    expect(await pieceOf(copyId, 1)).toMatchObject({ revision: 1 });

    const front = piece(0, 3, 1, 3);
    expect(await arrived(one, { number: 1, revision: 2 }, front)).toMatchObject({ ok: true });
    expect(await pieceOf(copyId, 1)).toEqual({
      number: 1,
      revision: 2,
      key: 1,
      bytes: 100_000,
      objectKey: object,
      data: null,
    });
    expect(await pieceOf(copyId, 0)).toMatchObject({ data: bytes(3) });
    // Its answer was lost, and it says so again.
    expect(await arrived(one, { number: 1, revision: 2 }, front)).toMatchObject({ bytes: 0 });
    // A small one takes its place, and its object goes.
    await write(one, piece(1, 3, 1, 5), piece(0, 4, 1, 4));
    expect(await drop(NOW)).toEqual([object]);
  });

  it('that are large may be on their way beside each other, and arrive in their order', async () => {
    const { one } = await withCopy();
    for (let number = 1; number <= COPY_PIECES_AHEAD; number += 1) {
      expect(await hold(one, { number }), String(number)).toMatchObject({ ok: true, added: 1 });
    }
    expect(await hold(one, { number: COPY_PIECES_AHEAD + 1 })).toMatchObject(no('copy_moved'));
    expect(await hold(one, { number: 0, revision: 2 })).toMatchObject(no('copy_moved'));
    expect(await arrived(one, { number: 2 }, piece(0, 2, 1, 2))).toMatchObject(no('copy_moved'));
    expect(await arrived(one, { number: 1 }, piece(0, 2, 1, 2))).toMatchObject({ ok: true });
    expect(await arrived(one, { number: 2 }, piece(0, 3, 1, 3))).toMatchObject({ ok: true });
    expect(await read(one)).toMatchObject([{ highest: 2 }]);
  });

  it('that two devices bring at once are those of the first', async () => {
    const { one, key } = await withCopy();
    const tablet = randomUUID();
    const copy = { version: 1, from: 1, keys: keysFor(5, tablet) };
    await sign(one, { action: 'add', device: tablet, by: key, copy });
    const mine = await hold(one, { number: 1 });
    const again = await hold(one, { number: 1 });
    const theirs = await hold(one, { number: 1, device: tablet });
    expect([mine.ok, again.ok, theirs.ok]).toEqual([true, true, true]);
    expect(await arrived(one, { number: 1, device: tablet }, piece(0, 2, 1, 2))).toMatchObject({
      ok: true,
    });
    expect(await arrived(one, { number: 1 }, piece(0, 2, 1, 3))).toMatchObject(no('copy_moved'));
    // What nobody needs any more goes: at once what was asked for again, the rest after its time.
    expect(await drop(NOW)).toEqual([mine.object]);
    const past = later(2 * COPY_HOLD_SECONDS * 1_000);
    expect(await drop(past)).toEqual([again.object]);
  });

  it('are written by no device that was taken off, and with no key of before', async () => {
    const { one, key } = await withCopy();
    const tablet = randomUUID();
    await sign(one, { action: 'add', device: tablet, by: key });
    await hold(one, { number: 1 });
    await hold(one, { number: 1, device: tablet });
    const copy = turned(2, idOf(one), key);
    await sign(one, { action: 'remove', device: tablet, copy });
    const front = piece(0, 2, 2, 2);
    const gone = { number: 1, device: tablet };
    expect(await arrived(one, gone, front)).toMatchObject(no('device_not_active'));
    expect(await hold(one, { ...gone, key: 2 })).toMatchObject(no('device_not_active'));
    expect(await writeBy(one, tablet, [front])).toMatchObject(no('device_not_active'));
    // Of another account it is none either.
    const eve = await firstPhone(db());
    expect(await writeBy(one, idOf(eve), [front])).toMatchObject(no('device_not_active'));

    expect(await arrived(one, { number: 1 }, front)).toMatchObject(no('copy_moved'));
    expect(await write(one, piece(0, 2, 1, 2))).toMatchObject(no('copy_moved'));
    expect(await write(one, front)).toMatchObject({ ok: true });
  });

  it('go whole when somebody deletes, and their numbers do not come again', async () => {
    const { one } = await withCopy();
    await write(one, ...[1, 2, 3].map((n) => piece(n, 1, 1, n, n)), piece(0, 2, 1, 1));
    const { object } = await hold(one, { number: 4 });
    expect(await arrived(one, { number: 4 }, piece(0, 3, 1, 2))).toMatchObject({ ok: true });
    expect(await takeAway(one, [2, 4], piece(0, 3, 1, 9))).toMatchObject(no('copy_moved'));
    const front = piece(0, 4, 1, 3);
    expect(await takeAway(one, [2, 4], front)).toEqual({ ok: true });
    expect(await takeAway(one, [2, 4], front)).toEqual({ ok: true });
    const [copy] = await read(one);
    expect(copy).toMatchObject({ highest: 4, revisions: { front: 4, highest: null } });
    const copyId = copy?.id ?? '';
    const { pieces, more } = await readCopyPieces(db(), {
      copyId,
      upTo: 1,
      before: 5,
      limit: 9,
      bytes: 1_000,
    });
    expect([pieces.map(({ number }) => number), more]).toEqual([[3, 1], false]);
    const [size] = await db().execute<{ bytes: string }>(
      sql`select bytes::text from chat_copies`,
      'objects',
    );
    expect(size).toEqual({ bytes: '5' });
    expect(await drop(NOW)).toEqual([object]);
    // What was left of them is written behind the others.
    for (const number of [2, 4]) {
      const again = [piece(number, 1, 1, 1), piece(0, 5, 1, 4)];
      expect(await write(one, ...again)).toMatchObject(no('copy_moved'));
      expect(await hold(one, { number })).toMatchObject(no('copy_moved'));
    }
    expect(await write(one, piece(5, 1, 1, 1), piece(0, 5, 1, 4))).toMatchObject({ ok: true });
  });

  it('are not more than a copy may have', async () => {
    const { one } = await withCopy();
    await db().execute(sql`update chat_copies set bytes = ${COPY_BYTES_MAX - 1}`);
    const larger = [piece(1, 1, 1, 1, 2), piece(0, 2, 1, 1)];
    expect(await write(one, ...larger)).toMatchObject(no('copy_full'));
    expect(await hold(one, { number: 1, bytes: 2 })).toMatchObject(no('copy_full'));
    // One that is replaced by one as long takes no more room.
    expect(await write(one, piece(0, 2, 1, 1))).toMatchObject({ ok: true });
    await db().execute(sql`update chat_copies set bytes = 1, highest = ${COPY_PIECES_MAX}`);
    const over = [piece(COPY_PIECES_MAX + 1, 1, 1, 1), piece(0, 3, 1, 1)];
    expect(await write(one, ...over)).toMatchObject(no('copy_full'));
  });

  it('are read the newest first, a few at a time', async () => {
    const { one } = await withCopy();
    await write(one, ...[1, 2, 3, 4].map((n) => piece(n, 1, 1, n, n, n)), piece(0, 2, 1, 1));
    const [{ id: copyId, highest } = { id: '', highest: 0 }] = await read(one);
    const page = async (before: number, limit: number, most: number) => {
      const { pieces, more } = await readCopyPieces(db(), {
        copyId,
        upTo: 1,
        before,
        limit,
        bytes: most,
      });
      return [pieces.map(({ number }) => number), more];
    };
    expect(await page(highest + 1, 3, 1_000)).toEqual([[4, 3, 2], true]);
    expect(await page(2, 3, 1_000)).toEqual([[1], false]);
    // No more than so many bytes, but always one.
    expect(await page(highest + 1, 4, 6)).toEqual([[4, 3], true]);
    expect(await page(highest + 1, 4, 1)).toEqual([[4], true]);
    expect(await page(1, 4, 1_000)).toEqual([[], false]);
  });
});

describe('what no device of the list sealed', () => {
  /** Somebody whose core made the copy, with a front piece of its own. */
  async function made() {
    const one = await firstPhone(db());
    const { core, account: accountId, session: sessionId } = one;
    const deviceId = idOf(one);
    const by = { checks, accountId, deviceId, now: NOW };
    const setup = await addPasskey(core, 1, SECONDS);
    const { copy, passkey } = setup;
    const { device, sealed } = passkey;
    const given = { credential: bytes(9), sealed };
    const enter = (keys: CopyIn) =>
      db().transaction((tx) =>
        addEntry(tx, {
          accountId,
          sessionId,
          entry: setup.entry,
          expected: 1,
          copy: keys,
          passkey: given,
          now: NOW,
        }),
      );
    const put = (...pieces: ArchivePiece[]) =>
      db().transaction((tx) => {
        const all = pieces.map(({ bytes: data, ...of }) => ({ ...of, data }));
        return writeCopyPieces(tx, { ...by, pieces: all });
      });
    const keys = (of: NonNullable<CopyIn>) =>
      db().transaction((tx) => startCopy(tx, { accountId, deviceId, ...of, now: NOW }));
    const begun = async () => {
      expect(await enter(copy)).toMatchObject({ ok: true });
      await core.lists.accepted(setup.entry);
      await core.recovery.seen(null, SECONDS);
      const front = await core.recovery.front('one', SECONDS);
      expect(await put(front)).toMatchObject({ ok: true });
      await core.recovery.taken(front.revision);
      return front;
    };
    if (copy === null) {
      throw new Error('No key came with the passkey.');
    }
    return { one, core, by, copy, passkey: device, enter, put, keys, begun };
  }
  type Sealed = {
    is: string;
    by: Uuid;
    key: { copy: Uuid; seeds: { version: number; seed: string }[] };
    list: { number: number };
  };
  /** The same bytes, with something else in them. */
  const changed = (from: Uint8Array, is: string, change: (sealed: Sealed) => void): Uint8Array => {
    const sealed = readFake<Sealed>(from, is);
    change(sealed);
    return makeFake(sealed);
  };

  it('is no key of the copy, and the entry it came with is not stored', async () => {
    const { one, passkey, copy, enter } = await made();
    const [mine, theirs] = copy.keys as [CopyKey, CopyKey];
    const other = (change: (sealed: Sealed) => void) => ({
      ...copy,
      keys: [mine, { ...theirs, sealed: changed(theirs.sealed, 'copy_key', change) }],
    });
    for (const wrong of [
      // Rubbish, for somebody else, by somebody else, under the list of before, of two copies or keys.
      { ...copy, keys: [mine, { ...theirs, sealed: bytes(1, 2, 3) }] },
      { ...copy, keys: [mine, { ...theirs, sealed: mine.sealed }] },
      other((sealed) => (sealed.by = randomUUID())),
      other((sealed) => (sealed.by = passkey)),
      other((sealed) => (sealed.list.number = 1)),
      other((sealed) => (sealed.key.copy = randomUUID())),
      other((sealed) => (sealed.key.seeds = [{ version: 1, seed: 'another' }])),
    ]) {
      expect(await enter(wrong)).toEqual(no('copy_invalid'));
    }
    expect((await lastOf(one.account)).number).toBe(1);
    expect(await enter(copy)).toMatchObject({ ok: true });
    // The device that begins a copy names it.
    const { key } = readFake<Sealed>(mine.sealed, 'copy_key');
    expect(await read(one)).toMatchObject([{ id: key.copy }]);
    // Nobody else begins one of that name.
    const eve = await made();
    const same = eve.copy.keys.map(({ to, sealed }) => ({
      to,
      sealed: changed(sealed, 'copy_key', (of) => (of.key.copy = key.copy)),
    }));
    expect(await eve.enter({ ...eve.copy, keys: same })).toEqual(no('copy_invalid'));
  });

  it('is no key beside another one of its version', async () => {
    const { one, core, begun } = await made();
    await begun();
    // Another passkey comes, with a key of the version there is.
    const { entry, copy, passkey } = await addPasskey(core, 2, SECONDS);
    const enter = (change: (sealed: Sealed) => void) =>
      db().transaction((tx) =>
        addEntry(tx, {
          accountId: one.account,
          sessionId: one.session,
          entry,
          expected: 2,
          copy: copy && {
            ...copy,
            keys: copy.keys.map(({ to, sealed }) => ({
              to,
              sealed: changed(sealed, 'copy_key', change),
            })),
          },
          passkey: { credential: bytes(9, 2), sealed: passkey.sealed },
          now: NOW,
        }),
      );
    expect(copy).toMatchObject({ version: 1, from: 1 });
    const other = await enter(({ key }) => (key.seeds = [{ version: 1, seed: 'another' }]));
    expect(other).toEqual(no('copy_invalid'));
    expect(await enter(() => undefined)).toMatchObject({ ok: true });
  });

  it('is no key after a front that is not there', async () => {
    const { one, core, keys, begun } = await made();
    const front = await begun();
    const { copy } = await core.recovery.turn({ from: 1, front: front.bytes });
    const hash = checks.hashOf(front.bytes);
    const naming = (named: { revision: number; hash: string } | null) => ({
      ...copy,
      keys: copy.keys.map(({ to, sealed }) => ({
        to,
        sealed: changed(sealed, 'copy_key', ({ key }) => Object.assign(key, { front: named })),
      })),
    });
    const { revision } = front;
    for (const wrong of [
      { revision: revision + 1, hash },
      { revision, hash: checks.hashOf(bytes(1)) },
    ]) {
      expect(await keys(naming(wrong))).toEqual(no('copy_invalid'));
    }
    expect(await read(one)).toMatchObject([{ version: 1 }]);
    expect(await keys(naming({ revision, hash }))).toEqual({ ok: true });
    expect(await read(one)).toMatchObject([{ version: 2 }]);
  });

  it('is no piece, and one from before the list went on is sealed again', async () => {
    const { one, core, by, put, begun } = await made();
    await begun();
    const first = await core.recovery.piece({ number: 1, revision: 1, lines: [] }, SECONDS);
    const front = await core.recovery.front('two', SECONDS);
    const wrong = changed(first.bytes, 'piece', (sealed) => (sealed.by = randomUUID()));
    for (const pieces of [
      [{ ...first, bytes: bytes(1, 2) }, front],
      [{ ...first, bytes: wrong }, front],
      // The place of one with the bytes of another.
      [{ ...first, bytes: front.bytes }, front],
      [first, { ...front, bytes: first.bytes }],
    ]) {
      expect(await put(...pieces)).toEqual({ ...no('copy_invalid'), state: null });
    }
    expect(await read(one)).toMatchObject([{ highest: 0, revisions: { front: 1 } }]);

    // A large one is looked at when it arrived, and has to be as long as was said.
    const place = { ...first, id: randomUUID(), objectKey: 'copy/large' };
    const size = first.bytes.length;
    const held = { ...by, ...place, bytes: size };
    expect(await db().transaction((tx) => holdCopyPiece(tx, held))).toMatchObject({ ok: true });
    const settle = (data: Uint8Array) =>
      db().transaction((tx) => {
        const given = { ...front, data: front.bytes };
        return settleCopyPiece(tx, { ...by, number: 1, revision: 1, data, front: given });
      });
    for (const data of [new Uint8Array(size), wrong, first.bytes.slice(1)]) {
      expect(await settle(data)).toMatchObject(no('copy_invalid'));
    }

    // Somebody comes onto the list meanwhile.
    const { entry, passkey, copy } = await addPasskey(core, 2, SECONDS);
    const entered = await db().transaction((tx) =>
      addEntry(tx, {
        accountId: one.account,
        sessionId: one.session,
        entry,
        expected: 2,
        passkey: { credential: bytes(9, 2), sealed: passkey.sealed },
        copy,
        now: NOW,
      }),
    );
    expect(entered).toMatchObject({ ok: true });
    expect(await put(first, front)).toEqual({ ...no('list_changed'), state: null });
    expect(await settle(first.bytes)).toEqual({ ...no('list_changed'), state: null });
    await core.lists.accepted(entry);
    const again = await core.recovery.piece({ number: 1, revision: 1, lines: [] }, SECONDS);
    const next = await core.recovery.front('two', SECONDS);
    expect(await put(again, next)).toMatchObject({ ok: true });
  });

  it('is found out also where the list left no state, or an old one', async () => {
    const { one, core, put, begun } = await made();
    await begun();
    for (const [n, state] of [null, bytes(1)].entries()) {
      const of = sql`account_id = ${one.account}::uuid`;
      await db().execute(sql`update chat_identities set list_state = ${state} where ${of}`);
      const lines = { number: n + 1, revision: 1, lines: [] };
      const { bytes: sealed, ...place } = await core.recovery.piece(lines, SECONDS);
      const wrong = changed(sealed, 'piece', (it) => (it.by = randomUUID()));
      const front = await core.recovery.front(`piece ${String(n)}`, SECONDS);
      expect(await put({ ...place, bytes: wrong }, front)).toMatchObject(no('copy_invalid'));
      expect(await put({ ...place, bytes: sealed }, front)).toMatchObject({ ok: true });
      await core.recovery.taken(front.revision);
      const [kept] = await db().execute<{ state: Uint8Array | null }>(
        sql`select list_state as state from chat_identities where ${of}`,
        'objects',
      );
      expect(readFake(kept?.state ?? bytes(), 'state of a list')).toMatchObject({
        account: one.account,
      });
    }
  });
});

describe('whoever holds a device of the list', () => {
  it('puts no second signing key in the place of the first, or before it', async () => {
    const { one, key } = await withCopy();
    const mine = { id: key, sealed: passkeyOf(1).sealed, until: null };
    // Another one for the same passkey stands beside it.
    const other = randomUUID();
    const sealed = bytes(66);
    const passkey = { credential: passkeyOf(1).credential, sealed };
    const add = { action: 'recovery_add', device: other, passkey } as const;
    const copy = { version: 1, from: 1, keys: keysFor(1, other) };
    expect(await sign(one, { ...add, copy })).toMatchObject({ ok: true });
    const both = await signingOf(one);
    expect(both).toHaveLength(2);
    expect(both).toEqual(expect.arrayContaining([mine, { id: other, sealed, until: null }]));
    const [found] = await read(one, byPasskey());
    expect(found?.keys.map(({ to }) => to).sort()).toEqual([key, other].sort());
    // Two of one version never stand on two sides of a page.
    const more = COPY_KEYS_AT_ONCE + 1;
    for (let version = 2; version <= more; version += 1) {
      expect(await turn(one, turned(version, idOf(one), key, other))).toEqual({ ok: true });
    }
    const [page] = await read(one, byPasskey());
    expect(page?.keys.map(({ version }) => version)).toEqual([6, 6, 5, 5, 4, 4, 3, 3, 2, 2]);
    expect(page?.moreKeys).toBe(true);
    // The id of one that went does not come back with other bytes.
    await sign(one, { action: 'recovery_remove', device: key });
    expect(await sign(one, { ...add, device: key })).toEqual(no('list_invalid'));
    expect(await signingOf(one)).toEqual([
      { id: other, sealed, until: null },
      { ...mine, until: IN_30_DAYS },
    ]);
  });
  it('keeps no passkey from bringing a device back, with or without a copy', async () => {
    const one = await firstPhone(db());
    const key = randomUUID();
    await sign(one, { action: 'recovery_add', device: key });
    // There is no copy, and the signing key is given all the same.
    expect(await read(one, byPasskey())).toEqual([]);
    expect(await signingOf(one)).toMatchObject([{ id: key }]);
    const back = randomUUID();
    expect(await sign(one, { action: 'add', device: back, by: key })).toMatchObject({ ok: true });
    // Once the passkey has left the account it brings nobody in, though the list still names it.
    const { credential } = passkeyOf(1);
    await db().transaction((tx) =>
      endPasskey(tx, { accountId: one.account, credential, now: NOW }),
    );
    const late = { action: 'add', device: randomUUID(), by: key } as const;
    expect(await sign(one, late)).toEqual(no('list_invalid'));
    expect(await sign(one, { action: 'remove', device: back })).toMatchObject({ ok: true });
  });
});

it('a passkey goes only with the touch of one on the list', async () => {
  const { one, key } = await withCopy();
  const second = randomUUID();
  await sign(one, { action: 'recovery_add', device: second, passkey: passkeyOf(2) });
  const off = { action: 'recovery_remove', device: key } as const;
  expect(await sign(one, { ...off, touchedBy: null })).toEqual(no('passkey_touch_required'));
  expect(await read(one, byPasskey())).toHaveLength(1);
  expect(await sign(one, { ...off, touchedBy: second })).toMatchObject({ ok: true });
  // Without it one goes that somebody added who came later.
  const third = randomUUID();
  await sign(one, { action: 'recovery_add', device: third, passkey: passkeyOf(3) });
  const later = { action: 'recovery_remove', device: third, touchedBy: null } as const;
  expect(await sign(one, later)).toEqual(no('passkey_touch_required'));
  addedLater.add(third);
  expect(await sign(one, later)).toMatchObject({ ok: true });
  // One that signs for itself was touched for it.
  const self = { action: 'recovery_remove', device: second, by: second } as const;
  expect(await sign(one, self)).toMatchObject({ ok: true });
});

it('after a restore of the database who went has no key of the copy any more', async () => {
  const { one, key } = await withCopy();
  const tablet = randomUUID();
  const copy: CopyIn = { version: 1, from: 1, keys: keysFor(1, tablet) };
  await sign(one, { action: 'add', device: tablet, by: key, copy });
  const last = await lastOf(one.account);
  const next = (of: Entry, fields: Partial<Entry>) =>
    ({ ...of, number: of.number + 1, previous: entryHash(of), ...fields }) as Entry;
  const replay = async (entry: Entry) =>
    db().transaction((tx) =>
      replayEntry(tx, {
        accountId: one.account,
        identity: entry.identity,
        number: entry.number,
        entry: makeFake(entry),
        at: NOW,
        now: NOW,
      }),
    );
  const off = next(last, { action: 'remove', device: tablet, by: idOf(one) });
  expect(await replay(off)).toBe('applied');
  expect(await read(one, { device: tablet })).toEqual([]);
  // Nobody gave a new key, so one is due.
  expect(await read(one)).toMatchObject([{ version: 1, isDue: true }]);
  // The last passkey went too: the copy is set aside as it would have been.
  const less = next(off, { action: 'recovery_remove', device: key, deviceClass: 'recovery' });
  expect(await replay(less)).toBe('applied');
  expect(await read(one)).toEqual([]);
  expect(await read(one, byPasskey())).toHaveLength(1);
});

it('after a restore of the database every copy is set aside, and the devices write another one', async () => {
  const all = [await withCopy(), await withCopy(), await withCopy()];
  const before: (Uuid | undefined)[] = [];
  for (const { one } of all) {
    before.push((await read(one))[0]?.id);
  }
  let after: Uuid | null = null;
  let left = 0;
  do {
    const page: Awaited<ReturnType<typeof leaveCopiesBehind>> = await db().transaction((tx) =>
      leaveCopiesBehind(tx, { now: NOW, after, copies: 2 }),
    );
    left += page.left;
    after = page.next;
  } while (after !== null);
  expect(left).toBeGreaterThanOrEqual(all.length);
  for (const [n, { one, key }] of all.entries()) {
    expect(await read(one)).toEqual([]);
    // A passkey alone finds the one of the backup, which says that it is not the one that counts.
    const old = { id: before[n], asideUntil: IN_30_DAYS };
    expect(await read(one, byPasskey())).toMatchObject([old]);
    expect(await write(one, piece(0, 2, 1, 8))).toMatchObject({ code: 'copy_moved', state: null });
    expect(await turn(one, newCopy(idOf(one), key))).toEqual({ ok: true });
    expect(await write(one, piece(1, 1, 1, 5), piece(0, 1, 1, 9))).toMatchObject({ ok: true });
    expect(await read(one, byPasskey())).toMatchObject([{ asideUntil: null }, old]);
  }
});

describe('the hour after somebody came back with a passkey', () => {
  const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);
  // Nothing here lets the time pass by itself.
  const signNow = (one: Phone, said: Said) => sign(one, { ...said, isJustNow: true });
  const waits = (seconds: number) => ({ ok: false, code: 'wait_after_return', seconds });
  /** A device that comes back, in a session of its own. */
  const back = async (one: Phone, key: Uuid, gone: Uuid | null = null, now = NOW) => {
    const [device, session] = [randomUUID(), randomUUID()];
    const action = gone === null ? 'add' : 'recovery_replace';
    const said = { action, device, by: key, session, now, ...(gone !== null && { gone }) } as const;
    return { device, session, done: await signNow(one, said) };
  };
  /** Another device comes with a code that `by` has read. */
  const link = (one: Phone, by: { device: Uuid; session: Uuid }, now = NOW) => {
    const comer = { device: randomUUID(), session: randomUUID() };
    const letIn = { request: randomUUID(), sessionId: comer.session };
    const said = {
      action: 'add',
      device: comer.device,
      by: by.device,
      session: by.session,
    } as const;
    return { comer, done: () => signNow(one, { ...said, letIn, now }) };
  };
  const onList = async (one: Phone) =>
    (await readDevices(db(), { accountId: one.account, sessionId: one.session }))
      .map(({ device }) => device)
      .sort();

  it('gives a stolen device no way to link another one and take off whoever came back', async () => {
    const { one: stolen, key } = await withCopy();
    const thief = { device: idOf(stolen), session: stolen.session };
    const helper = link(stolen, thief);
    expect(await helper.done()).toMatchObject({ ok: true });

    // One return. Neither of the two can do anything to it, nor bring in a third.
    const mine = await back(stolen, key);
    expect(mine.done).toMatchObject({ ok: true });
    for (const by of [thief, helper.comer]) {
      const said = { by: by.device, session: by.session } as const;
      const off = { ...said, action: 'remove', device: mine.device } as const;
      const [at10, at3599] = [at(10), at(3_599)];
      expect(await signNow(stolen, { ...off, now: at10 })).toEqual(waits(3_590));
      expect(await signNow(stolen, { ...off, now: at3599 })).toEqual(waits(1));
      expect(await link(stolen, by, at10).done()).toEqual(waits(3_590));
      const add = { ...said, action: 'recovery_add', device: randomUUID(), now: at10 } as const;
      expect(await signNow(stolen, add)).toEqual(waits(3_590));
      const anew = { ...said, action: 'replace', device: randomUUID(), now: at10 } as const;
      expect(await signNow(stolen, anew)).toEqual(waits(3_590));
    }
    expect(await onList(stolen)).toEqual([thief.device, helper.comer.device, mine.device].sort());

    // The owner takes both off at once, and lets another device of their own in.
    for (const { device } of [thief, helper.comer]) {
      const off = { action: 'remove', device, by: mine.device, session: mine.session } as const;
      expect(await signNow(stolen, { ...off, touchedBy: key, now: at(20) })).toMatchObject({
        ok: true,
      });
    }
    const tablet = link(stolen, mine, at(30));
    expect(await tablet.done()).toMatchObject({ ok: true });
    expect(await onList(stolen)).toEqual([mine.device, tablet.comer.device].sort());
  });

  it('begins anew with each return, and is that of the newest one', async () => {
    const { one, key } = await withCopy();
    const [first, second] = [await back(one, key), await back(one, key, null, at(1_800))];
    expect(second.done).toMatchObject({ ok: true });
    const off = (device: Uuid, by: typeof first, now: Date) =>
      signNow(one, { action: 'remove', device, by: by.device, session: by.session, now });
    expect(await off(idOf(one), first, at(3_700))).toEqual(waits(1_700));
    expect(await off(idOf(one), second, at(3_700))).toMatchObject({ ok: true });
    expect(await off(second.device, first, at(5_400))).toMatchObject({ ok: true });
  });

  it('holds nobody who takes themselves off or touches a passkey of the account', async () => {
    const { one, key } = await withCopy();
    const helper = link(one, { device: idOf(one), session: one.session });
    await helper.done();
    const mine = await back(one, key);
    const { device, session } = helper.comer;
    expect(await signNow(one, { action: 'remove', device, by: device, session })).toMatchObject({
      ok: true,
    });
    const off = { action: 'remove', device: mine.device } as const;
    expect(await signNow(one, off)).toEqual(waits(3_600));
    expect(await signNow(one, { ...off, touchedBy: key })).toMatchObject({ ok: true });

    // One that was taken off the account signs nothing any more, though it is on the list.
    const next = await signNow(one, {
      action: 'recovery_add',
      device: randomUUID(),
      touchedBy: key,
    });
    expect(next).toMatchObject({ ok: true });
    await db().transaction((tx) =>
      endPasskey(tx, { accountId: one.account, credential: passkeyOf(1).credential, now: NOW }),
    );
    expect(await signNow(one, { ...off, device: randomUUID(), touchedBy: key })).toEqual(
      waits(3_600),
    );
  });

  it('lets an honest phone turn the key of the copy afterwards', async () => {
    const { one, key } = await withCopy();
    const mine = await back(one, key);
    const keys = turned(2, idOf(one), key, mine.device);
    expect(await turn(one, keys, at(5))).toEqual(waits(3_595));
    // It is due all the while, and nothing was changed.
    expect(await read(one)).toMatchObject([{ version: 1 }]);
    expect(await turn(one, keys, at(3_600))).toEqual({ ok: true });
  });

  it('holds up a fresh start too, but for the session of whoever came back', async () => {
    const { one, key } = await withCopy();
    const mine = await back(one, key);
    /** A fresh start by somebody who has just signed in, in this session. */
    const anew = async (sessionId: Uuid, now: Date) => {
      const device = await phone(one.account);
      const { entry } = await device.core.lists.reset(SECONDS + 60);
      const input = { accountId: one.account, sessionId, entry, signedInAt: now, now };
      return db().transaction((tx) => resetIdentity(tx, input));
    };
    const [mailbox, again] = [randomUUID(), randomUUID()];
    expect(await anew(mailbox, at(40))).toEqual(waits(3_560));
    expect(await anew(one.session, at(40))).toEqual(waits(3_560));
    expect(await onList(one)).toEqual([idOf(one), mine.device].sort());

    // The person at the device that came back begins anew, and the hour goes on for the new list.
    expect(await anew(mine.session, at(60))).toEqual({ ok: true });
    expect(await onList(one)).toHaveLength(1);
    expect(await anew(again, at(90))).toEqual(waits(3_510));
    expect(await anew(mine.session, at(100))).toEqual({ ok: true });
    expect(await anew(again, at(3_600))).toEqual({ ok: true });
  });

  it('goes on for the same device with new keys', async () => {
    const { one, key } = await withCopy();
    const mine = await back(one, key);
    const anew = { device: randomUUID(), session: mine.session };
    const said = { action: 'replace', by: mine.device, session: mine.session } as const;
    expect(await signNow(one, { ...said, device: anew.device })).toMatchObject({ ok: true });
    const off = { action: 'remove', device: idOf(one), now: at(60) } as const;
    expect(await signNow(one, { ...off, action: 'remove', device: anew.device })).toEqual(
      waits(3_540),
    );
    expect(await signNow(one, { ...off, by: anew.device, session: anew.session })).toMatchObject({
      ok: true,
    });
  });

  it('is there after a restore of the database, from the time of the entry', async () => {
    const { one, key } = await withCopy();
    const last = await lastOf(one.account);
    const device = randomUUID();
    const said = { action: 'add', device, deviceClass: 'ios', by: key, touchedBy: null } as const;
    const entry = { ...last, ...said, number: last.number + 1, previous: entryHash(last) } as Entry;
    const replayed = await db().transaction((tx) =>
      replayEntry(tx, {
        ...{ accountId: one.account, identity: last.identity },
        ...{ number: entry.number, entry: makeFake(entry), at: NOW, now: at(1_200) },
      }),
    );
    expect(replayed).toBe('applied');
    const off = { action: 'remove', device } as const;
    expect(await signNow(one, { ...off, now: at(1_200) })).toEqual(waits(2_400));
    expect(await signNow(one, { ...off, now: at(3_600) })).toMatchObject({ ok: true });
  });

  it('goes on for the new list after a restore too', async () => {
    const { one, key } = await withCopy();
    await back(one, key);
    const anew = await phone(one.account);
    const { entry } = await anew.core.lists.reset(SECONDS + 60);
    const { identity } = readFake<Entry>(entry, 'entry');
    const replayed = await db().transaction((tx) =>
      replayEntry(tx, {
        ...{ accountId: one.account, identity, number: 1, entry },
        ...{ at: at(60), now: at(1_200) },
      }),
    );
    expect(replayed).toBe('applied');
    const next = await phone(one.account);
    const again = await next.core.lists.reset(SECONDS + 60);
    const input = { accountId: one.account, sessionId: randomUUID(), entry: again.entry };
    const now = at(1_200);
    expect(
      await db().transaction((tx) => resetIdentity(tx, { ...input, signedInAt: now, now })),
    ).toEqual(waits(2_400));
  });
});
