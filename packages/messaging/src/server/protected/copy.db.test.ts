import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { PROTECTED_BYTES_MAX } from '../../protected/types.ts';
import type { ListAction, Uuid } from '../../protected/types.ts';
import { DAY_MS, NOW, later } from '../store/testing/world.ts';
import {
  COPIES_ASIDE_MAX,
  COPY_ASIDE_DAYS,
  COPY_BYTES_MAX,
  COPY_HOLD_SECONDS,
  COPY_KEYS_AT_ONCE,
  COPY_PIECES_AHEAD,
  COPY_PIECES_MAX,
  dropCopies,
  holdCopyPiece,
  readCopies,
  readCopyPieces,
  readHeldCopyPiece,
  readListOfCopy,
  removeCopyPieces,
  endPasskey,
  readCopyFronts,
  readKeysOfCopy,
  settleCopyPiece,
  writeCopyPieces,
} from './copy.ts';
import type { CopyIn, CopyReader } from './copy.ts';
import { deviceLists, readDeviceList } from './devices.ts';
import { entryHash, makeFake, readFake } from './testing/fake-checks.ts';
import type { Entry } from './testing/fake-checks.ts';
import { SECONDS, firstPhone, host, phone, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';

const db = protectedDatabase();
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
type Said = {
  action: ListAction;
  device: Uuid;
  copy?: CopyIn;
  passkey?: { credential: Uint8Array; sealed: Uint8Array } | null;
  by?: Uuid;
  gone?: Uuid;
  /** Of a device that signs for itself, or is let in. */
  session?: Uuid;
};
/** The next entry of somebody's list, as the core of tests would sign it, with what comes beside it. */
async function sign(one: Phone, said: Said) {
  const { action, device, copy = null, passkey, by, gone, session } = said;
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
  } as Entry);
  return db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      // Who comes with another key than that of a device has a session of its own.
      sessionId: session ?? (by === undefined ? one.session : randomUUID()),
      entry,
      expected: last.number,
      copy,
      passkey: passkey ?? (action === 'recovery_add' ? passkeyOf(1) : null),
      now: NOW,
    }),
  );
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
  db().transaction((tx) =>
    startCopy(tx, {
      accountId: one.account,
      deviceId: idOf(one),
      version: 1,
      from: 0,
      keys,
      now,
    }),
  );
/** The keys of a copy that is there, without an entry. */
const turn = (one: Phone, copy: ReturnType<typeof turned>) =>
  db().transaction((tx) =>
    startCopy(tx, { accountId: one.account, deviceId: idOf(one), ...copy, now: NOW }),
  );
/** The copies somebody can open, each with what its newest key says. */
const read = async (one: Phone, reader: CopyReader = { device: idOf(one) }, now = NOW) => {
  const copies = await readCopies(db(), { accountId: one.account, reader, now });
  return copies.map((copy) => ({ ...copy, to: copy.keys[0]?.to, sealed: copy.keys[0]?.sealed }));
};
/** The one piece with this number that counts. */
const pieceOf = async (copyId: Uuid, number: number) => {
  if (number === 0) {
    return (await readCopyFronts(db(), { copyId, upTo: 99, now: NOW }))[0];
  }
  const of = { copyId, upTo: 99, before: number + 1, limit: 1, bytes: 1 };
  return (await readCopyPieces(db(), of)).pieces.find((one) => one.number === number);
};
const byPasskey = (n = 1): CopyReader => ({
  credential: passkeyOf(n).credential,
  isRemoved: false,
});
const byRemoved = (n = 1): CopyReader => ({ ...byPasskey(n), isRemoved: true });

const piece = (number: number, revision: number, key: number, ...data: number[]) => ({
  number,
  revision,
  key,
  data: bytes(...data),
});
const write = (one: Phone, ...pieces: ReturnType<typeof piece>[]) =>
  db().transaction((tx) =>
    writeCopyPieces(tx, { accountId: one.account, deviceId: idOf(one), pieces, now: NOW }),
  );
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
const arrived = (
  one: Phone,
  of: { number: number; revision?: number; device?: Uuid },
  front: ReturnType<typeof piece>,
) =>
  db().transaction((tx) =>
    settleCopyPiece(tx, {
      accountId: one.account,
      deviceId: of.device ?? idOf(one),
      number: of.number,
      revision: of.revision ?? 1,
      front,
      now: NOW,
    }),
  );
const drop = async (now: Date) =>
  (await db().transaction((tx) => dropCopies(tx, { now, limit: 100 }))).objectKeys;
const reset = async (account: Uuid, copy?: (self: Uuid) => CopyIn): Promise<Phone> => {
  const anew = await phone(account);
  const { entry } = await anew.core.lists.reset(SECONDS + 60);
  const done = await db().transaction((tx) =>
    resetIdentity(tx, {
      accountId: account,
      sessionId: anew.session,
      entry,
      signedInAt: NOW,
      copy: copy?.(idOf(anew)) ?? null,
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
    expect(await read(one)).toMatchObject([
      { ...common, sealed: bytes(1, 0), to: idOf(one), signingKey: null },
    ]);
    expect(await read(one, byPasskey())).toMatchObject([
      { ...common, sealed: bytes(1, 1), to: key, signingKey: passkeyOf(1).sealed },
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
    expect(await sign(one, { ...add, copy: forNew(randomUUID()) })).toEqual(no('copy_invalid'));
    expect(
      await sign(one, { ...add, copy: { version: 2, from: 2, keys: keysFor(2, tablet) } }),
    ).toEqual(no('copy_moved'));
    expect(await sign(one, { ...add, copy: forNew(tablet) })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toMatchObject([{ sealed: bytes(5, 0) }]);
    const add2 = { action: 'recovery_add', device: second, passkey: passkeyOf(2) } as const;
    expect(await sign(one, { ...add2, copy: forNew(second) })).toMatchObject({ ok: true });
    expect(await read(one, byPasskey(2))).toMatchObject([{ signingKey: passkeyOf(2).sealed }]);

    // A device goes, with a new key for all who stay.
    const goes = { action: 'remove', device: tablet } as const;
    const stay = [idOf(one), key, second];
    expect(await sign(one, { ...goes, copy: forNew(idOf(one)) })).toEqual(no('copy_invalid'));
    expect(await sign(one, { ...goes, copy: turned(2, ...stay, tablet) })).toEqual(
      no('copy_invalid'),
    );
    expect(await sign(one, { ...goes, copy: turned(3, ...stay) })).toEqual(no('copy_moved'));
    expect(await sign(one, { ...goes, copy: turned(2, ...stay) })).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: 2, sealed: bytes(2, 0) }]);
    // The passkeys keep their signing keys, which nobody could make again.
    expect(await read(one, byPasskey())).toMatchObject([
      { sealed: bytes(2, 1), signingKey: passkeyOf(1).sealed },
    ]);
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
    expect(mine).toMatchObject({ keys: [now, before], moreKeys: false });
    expect(await read(one)).toMatchObject([{ keys: [{ version: 2, until: null }] }]);
    // Each key has the last front that was written with it.
    const frontsOf = async (upTo: number, at = NOW) =>
      (await readCopyFronts(db(), { copyId: mine?.id ?? '', upTo, now: at })).map(
        ({ revision, data }) => [revision, data],
      );
    expect(await frontsOf(2)).toEqual([
      [2, bytes(8)],
      [1, bytes(7)],
    ]);
    expect(await frontsOf(1)).toEqual([[1, bytes(7)]]);

    // One of two passkeys goes. It opens what there was, and nothing that comes after.
    const add = { action: 'recovery_add', device: second, passkey: passkeyOf(2) } as const;
    await sign(one, { ...add, copy: { version: 2, from: 2, keys: keysFor(2, second) } });
    const less = { action: 'recovery_remove', device: key } as const;
    const left = turned(3, idOf(one), second);
    expect(await sign(one, { ...less, copy: left })).toMatchObject({ ok: true });
    for (const reader of [byPasskey(), byRemoved()]) {
      expect(await read(one, reader)).toMatchObject([
        { signingKey: passkeyOf(1).sealed, keys: [{ version: 2, until: IN_30_DAYS }, before] },
      ]);
      expect(await read(one, reader, IN_30_DAYS)).toEqual([]);
    }
    await write(one, piece(2, 1, 3, 6), piece(0, 3, 3, 9));
    const copyId = mine?.id ?? '';
    const page = { copyId, before: 9, limit: 9, bytes: 99 };
    const numbers = async (upTo: number) =>
      (await readCopyPieces(db(), { ...page, upTo })).pieces.map(({ number }) => number);
    expect([await numbers(2), await numbers(3)]).toEqual([[1], [2, 1]]);

    // After their time the keys of before go, with their fronts.
    await drop(IN_30_DAYS);
    const seen = await read(one, byPasskey(2));
    expect(seen).toMatchObject([{ keys: [{ version: 3, until: null }], asideUntil: null }]);
    expect(await frontsOf(3)).toEqual([[3, bytes(9)]]);
    expect(await db().$count(sql`chat_copy_keys where copy_id = ${copyId}::uuid`)).toBe(2);
  });

  it('come a few at a time, so that turning them often hides none', async () => {
    const { one, key } = await withCopy();
    const last = COPY_KEYS_AT_ONCE + 2;
    for (let version = 2; version <= last; version += 1) {
      expect(await turn(one, turned(version, idOf(one), key))).toEqual({ ok: true });
    }
    const [copy] = await read(one, byPasskey());
    expect([copy?.keys.length, copy?.moreKeys]).toEqual([COPY_KEYS_AT_ONCE, true]);
    const of = { accountId: one.account, copyId: copy?.id ?? '', now: NOW };
    const rest = await readKeysOfCopy(db(), { ...of, reader: byPasskey(), before: 3 });
    expect(rest).toMatchObject({ keys: [{ version: 2 }, { version: 1 }], more: false });
    const strange = { ...of, reader: byPasskey(2), before: 3 };
    expect(await readKeysOfCopy(db(), strange)).toEqual({ keys: [], more: false });
    // The next version alone, and for everybody on the list.
    for (const version of [last, last + 2]) {
      expect(await turn(one, turned(version, idOf(one), key))).toEqual(no('copy_moved'));
    }
    expect(await turn(one, turned(last + 1, idOf(one)))).toEqual(no('copy_invalid'));
  });

  it('are not made by whoever leaves, and nothing is written before there are new ones', async () => {
    const { one, key } = await withCopy();
    const [tablet, session] = [randomUUID(), randomUUID()];
    const copy = { version: 1, from: 1, keys: keysFor(5, tablet) };
    await sign(one, { action: 'add', device: tablet, by: key, copy, session });
    const leave = { action: 'remove', device: tablet, by: tablet, session } as const;
    const turnedByIt = turned(2, idOf(one), key);
    expect(await sign(one, { ...leave, copy: turnedByIt })).toEqual(no('copy_invalid'));
    await hold(one, { number: 1 });
    expect(await sign(one, leave)).toMatchObject({ ok: true });
    expect(await read(one, { device: tablet })).toEqual([]);
    expect(await read(one)).toMatchObject([{ version: 1, isDue: true, sealed: bytes(1, 0) }]);

    const due = { ...no('copy_missing'), state: { version: 1, isDue: true } };
    const front = piece(0, 2, 1, 2);
    expect(await write(one, front)).toMatchObject(due);
    expect(await hold(one, { number: 1 })).toMatchObject(due);
    expect(await arrived(one, { number: 1 }, front)).toMatchObject(due);
    const away = { accountId: one.account, deviceId: idOf(one), numbers: [1], front, now: NOW };
    expect(await db().transaction((tx) => removeCopyPieces(tx, away))).toMatchObject(due);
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
    expect(await read(one, byRemoved())).toMatchObject([{ keys: [before], moreKeys: false }]);
    expect(await read(one, byRemoved(), IN_30_DAYS)).toEqual([]);

    // Once the copy is set aside it opens that too.
    await write(one, piece(0, 2, 2, 2));
    await sign(one, { action: 'recovery_remove', device: key });
    expect(await read(one, byRemoved())).toMatchObject([
      { asideUntil: IN_30_DAYS, keys: [{ version: 2, until: null }, before] },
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
    expect(await read(one, byPasskey())).toMatchObject([
      { id: first?.id, signingKey: passkeyOf(1).sealed, asideUntil: IN_30_DAYS },
    ]);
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
      signingKey: passkeyOf(1).sealed,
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
    expect(await read(one, byPasskey())).toMatchObject([{ signingKey: passkeyOf(1).sealed }]);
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
    expect(await read(last, byPasskey())).toMatchObject([
      { signingKey: passkeyOf(1).sealed, asideUntil: IN_30_DAYS },
    ]);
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
      [piece(2, 1, 1, 3), piece(2, 1, 1, 3)],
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
    await sign(one, { action: 'add', device: tablet, by: key });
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
    const byTablet = { accountId: one.account, deviceId: tablet, pieces: [front], now: NOW };
    const written = await db().transaction((tx) => writeCopyPieces(tx, byTablet));
    expect(written).toMatchObject(no('device_not_active'));
    // Of another account it is none either.
    const eve = await firstPhone(db());
    const byEve = { ...byTablet, deviceId: idOf(eve) };
    const strange = await db().transaction((tx) => writeCopyPieces(tx, byEve));
    expect(strange).toMatchObject(no('device_not_active'));

    expect(await arrived(one, { number: 1 }, front)).toMatchObject(no('copy_moved'));
    expect(await write(one, piece(0, 2, 1, 2))).toMatchObject(no('copy_moved'));
    expect(await write(one, front)).toMatchObject({ ok: true });
  });

  it('go whole when somebody deletes, and their numbers do not come again', async () => {
    const { one } = await withCopy();
    await write(one, ...[1, 2, 3].map((n) => piece(n, 1, 1, n, n)));
    const { object } = await hold(one, { number: 4 });
    expect(await arrived(one, { number: 4 }, piece(0, 2, 1, 2))).toMatchObject({ ok: true });
    const takeAway = (numbers: number[], front: ReturnType<typeof piece>) =>
      db().transaction((tx) =>
        removeCopyPieces(tx, {
          accountId: one.account,
          deviceId: idOf(one),
          numbers,
          front,
          now: NOW,
        }),
      );
    expect(await takeAway([2, 4], piece(0, 2, 1, 9))).toMatchObject(no('copy_moved'));
    const front = piece(0, 3, 1, 3);
    expect(await takeAway([2, 4], front)).toEqual({ ok: true });
    expect(await takeAway([2, 4], front)).toEqual({ ok: true });
    const [copy] = await read(one);
    expect(copy).toMatchObject({ highest: 4, revisions: { front: 3, highest: null } });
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
      expect(await write(one, piece(number, 1, 1, 1))).toMatchObject(no('copy_moved'));
      expect(await hold(one, { number })).toMatchObject(no('copy_moved'));
    }
    expect(await write(one, piece(5, 1, 1, 1), piece(0, 4, 1, 4))).toMatchObject({ ok: true });
  });

  it('are not more than a copy may have', async () => {
    const { one } = await withCopy();
    await db().execute(sql`update chat_copies set bytes = ${COPY_BYTES_MAX - 1}`);
    expect(await write(one, piece(1, 1, 1, 1, 2))).toMatchObject(no('copy_full'));
    expect(await hold(one, { number: 1, bytes: 2 })).toMatchObject(no('copy_full'));
    // One that is replaced by one as long takes no more room.
    expect(await write(one, piece(0, 2, 1, 1))).toMatchObject({ ok: true });
    await db().execute(sql`update chat_copies set bytes = 1, highest = ${COPY_PIECES_MAX}`);
    const over = piece(COPY_PIECES_MAX + 1, 1, 1, 1);
    expect(await write(one, over)).toMatchObject(no('copy_full'));
  });

  it('are read the newest first, a few at a time', async () => {
    const { one } = await withCopy();
    await write(one, ...[1, 2, 3, 4].map((n) => piece(n, 1, 1, n, n, n)));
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
