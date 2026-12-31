import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type * as Built from '../../../../protected-core/check/node/index.mjs';
import type { Uuid } from '../../protected/types.ts';
import { NOW, later } from '../store/testing/world.ts';
import { bytesParam } from './bytes.ts';
import { readCopies } from './copy.ts';
import type { CopyIn } from './copy.ts';
import { deviceLists, readDeviceList, readDevices } from './devices.ts';
import type { ProtectedHost, SignatureChecks } from './host.ts';
import { keyPackages } from './packages.ts';
import { deviceSignIns, holdDeviceOfSession } from './sessions.ts';
import { host as testHost, protectedDatabase } from './testing/world.ts';

// The rules for devices with real signatures: the built checks, and bytes that the real core made once.
// Its private keys are gone, so nothing else can be signed here; the rest is tested with the core of
// tests. A missing module fails this file.

const at = (path: string) => new URL(`../../../../protected-core/check/${path}`, import.meta.url);
const built = (await import(at('dist/index.mjs').href)) as typeof Built;

type Vectors = {
  account: Uuid;
  phone: Uuid;
  tablet: Uuid;
  /** First the phone, then the tablet, then the tablet is taken off. */
  entries: [string, string, string];
  /** First entries of others' devices, whose ids are no uuids. */
  strange: string[];
  package: string;
  /** Good, but it lacks what a group asks of whoever comes in. */
  barePackage: string;
  /** A second longer than any device makes them. */
  longPackage: string;
  proof: { session: Uuid; value: string; signature: string };
  /** The recovery key of the passkey that the phone added. */
  recovery: Uuid;
  /** The phone, the tablet by an entry that names no key for the copy, then a passkey, with the keys. */
  listOfBefore: { entries: [string, string, string]; copyKeys: [string, string] };
  /** After the first two entries: the tablet adds a passkey, and either of them takes it off, untouched. */
  passkeyOfTablet: { time: number; entry: string; offByPhone: string; offByTablet: string };
};
const vectors = JSON.parse(readFileSync(at('vectors.json'), 'utf8')) as Vectors;
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));
const [first, second, third] = vectors.entries.map(bytes) as [Uint8Array, Uint8Array, Uint8Array];

const checks: SignatureChecks = {
  checkList: (account, entries, now) => built.checkList(account, entries, now),
  checkNext: (account, head, state, entries, now) =>
    built.checkNext(account, head, state, entries, now),
  checkSealed: (state, sealed) => built.checkSealed(state, sealed),
  checkProof: (device, session, value, signature) => {
    built.checkProof(device, session, value, signature);
  },
  checkPackage: (device, given, now) => built.checkPackage(device, given, now),
  readRoster: (roster) => built.readRoster(roster),
  hashOf: (given) => createHash('sha384').update(given).digest('hex'),
};
const AT = Math.floor(NOW.getTime() / 1_000);
const host: ProtectedHost = { ...testHost, checks };
const db = protectedDatabase();
const { addEntry } = deviceLists(host);
const { storePackages } = keyPackages(host);
const { signInDevice } = deviceSignIns(host);

const { account, phone, tablet } = vectors;
const [phoneSession, tabletSession] = [randomUUID(), randomUUID()];
const no = (code: string) => ({ ok: false, code });

const hand = (entry: Uint8Array, expected: number, sessionId = phoneSession) =>
  db().transaction((tx) =>
    addEntry(tx, { accountId: account, sessionId, entry, expected, now: NOW }),
  );

/** What the check before has left: of this version, of the one before it, or nothing. */
type StateKept = 'this' | 'earlier' | 'none';
const STATES_KEPT = ['this', 'earlier', 'none'] as const;
/** The seventh and eighth byte are the version, and no other one is read. */
const ofEarlier = (state: Uint8Array): Uint8Array => state.with(7, 1);

/** The tablet as it stands after the second entry, with the key that the real check reads there. */
async function placeTablet(kept: StateKept = 'this', by = second): Promise<void> {
  const { identity, hash, newest, state } = built.checkList(account, [first, by], AT);
  expect(newest.device).toBe(tablet);
  const left = { this: state, earlier: ofEarlier(state), none: null }[kept];
  const hex = (value: string) => sql`${Buffer.from(value, 'hex')}::bytea`;
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`insert into chat_device_lists (account_id, identity, number, hash, entry)
          values (${account}::uuid, ${hex(identity)}, 2, ${hex(hash)}, ${Buffer.from(by)}::bytea)`,
    );
    await tx.execute(
      sql`update chat_identities
          set list_number = 2, list_hash = ${hex(hash)},
              list_state = ${left === null ? null : bytesParam(left)}
          where account_id = ${account}::uuid`,
    );
    await tx.execute(
      sql`insert into chat_devices (id, account_id, device_class, signature_key, session_id)
          values (${tablet}::uuid, ${account}::uuid, ${newest.deviceClass},
                  ${hex(newest.signatureKey)}, ${tabletSession}::uuid)`,
    );
  });
}

async function keyOf(device: Uuid): Promise<Uint8Array> {
  const [row] = await db().execute<{ key: Uint8Array }>(
    sql`select signature_key as key from chat_devices where id = ${device}::uuid`,
    'objects',
  );
  return row?.key ?? new Uint8Array();
}

const names = async () =>
  (await readDevices(db(), { accountId: account, sessionId: phoneSession })).map(
    ({ device }) => device,
  );

beforeEach(async () => {
  await db().execute(sql`delete from users where id = ${account}::uuid`);
  await db().execute(sql`insert into users (id) values (${account}::uuid)`);
  expect(await hand(first, 0)).toEqual({ ok: true, number: 1 });
});

describe('with real signatures', () => {
  it('a list goes from the first device to a second one and back to one', async () => {
    expect(await names()).toEqual([phone]);
    // The second entry answers no pairing, so it lets nobody in by itself.
    expect(await hand(second, 1)).toEqual(no('list_invalid'));
    await placeTablet();
    expect((await names()).sort()).toEqual([phone, tablet].sort());
    expect(await hand(third, 2, tabletSession)).toEqual(no('device_not_active'));
    expect(await hand(third, 2)).toEqual({ ok: true, number: 3 });
    expect(await names()).toEqual([phone]);
    const list = await readDeviceList(db(), { accountId: account });
    expect(built.checkList(account, list?.entries ?? [], AT).number).toBe(3);
  });

  it('a passkey goes without a touch when a later device added it, and not otherwise', async () => {
    const { entry, offByPhone, offByTablet } = vectors.passkeyOfTablet;
    const passkey = { credential: Uint8Array.of(1), sealed: Uint8Array.of(2) };
    await placeTablet();
    const add = { accountId: account, sessionId: tabletSession, entry: bytes(entry), expected: 2 };
    expect(
      await db().transaction((tx) => addEntry(tx, { ...add, copy: null, passkey, now: NOW })),
    ).toEqual({ ok: true, number: 3 });
    // The tablet has added it itself, so it needs the touch.
    expect(await hand(bytes(offByTablet), 3, tabletSession)).toEqual(no('list_invalid'));
    expect(await hand(bytes(offByPhone), 3)).toEqual({ ok: true, number: 4 });
  });

  it('a device whose entry named no key for the copy keeps nobody from beginning one', async () => {
    const { entries, copyKeys } = vectors.listOfBefore;
    const [, before, third] = entries.map(bytes) as [Uint8Array, Uint8Array, Uint8Array];
    await placeTablet('this', before);
    const [forPhone, forPasskey] = copyKeys.map(bytes) as [Uint8Array, Uint8Array];
    const copy: CopyIn = {
      version: 1,
      from: 0,
      keys: [
        { to: phone, sealed: forPhone },
        { to: vectors.recovery, sealed: forPasskey },
      ],
    };
    const passkey = { credential: Uint8Array.of(1), sealed: Uint8Array.of(2) };
    const input = { accountId: account, sessionId: phoneSession, entry: third, expected: 2 };
    expect(
      await db().transaction((tx) => addEntry(tx, { ...input, copy, passkey, now: NOW })),
    ).toEqual({ ok: true, number: 3 });
    const of = (device: Uuid) =>
      readCopies(db(), { accountId: account, reader: { device }, now: NOW });
    expect(await of(phone)).toMatchObject([{ version: 1, keys: [{ to: phone }] }]);
    expect(await of(tablet)).toEqual([]);
  });

  it('one more entry says the same with what the check before has left, an older one or none', async () => {
    const { identity, hash, state: kept } = built.checkList(account, [first, second], AT);
    const head = { identity, number: 2, hash };
    expect(() => built.checkNext(account, head, ofEarlier(kept), [third], AT)).toThrow(
      expect.objectContaining({ code: 'state_old' }) as Error,
    );
    const states = new Set<string>();
    for (const each of STATES_KEPT) {
      await db().execute(sql`delete from users where id = ${account}::uuid`);
      await db().execute(sql`insert into users (id) values (${account}::uuid)`);
      await hand(first, 0);
      await placeTablet(each);
      expect(await hand(third, 2)).toEqual({ ok: true, number: 3 });
      const [row] = await db().execute<{ state: string }>(
        sql`select encode(list_state, 'hex') as state from chat_identities
            where account_id = ${account}::uuid`,
        'objects',
      );
      states.add(row?.state ?? '');
    }
    const [state] = states;
    expect(states.size).toBe(1);
    expect(state).toBe(
      Buffer.from(built.checkList(account, [first, second, third], AT).state).toString('hex'),
    );
  });

  it.each(STATES_KEPT)('no entry is taken that was changed (state kept: %s)', async (kept) => {
    expect(await hand(third, 1)).toEqual(no('list_invalid'));
    await placeTablet(kept);
    for (const place of [0, 9, 200, 2000, third.length - 1]) {
      const changed = third.slice();
      changed[place] = (changed[place] ?? 0) ^ 1;
      expect(await hand(changed, 2)).toEqual(no('list_invalid'));
    }
    const other = randomUUID();
    await db().execute(sql`insert into users (id) values (${other}::uuid)`);
    const taken = await db().transaction((tx) =>
      addEntry(tx, {
        accountId: other,
        sessionId: randomUUID(),
        entry: first,
        expected: 0,
        now: NOW,
      }),
    );
    expect(taken).toEqual(no('list_invalid'));
    expect(await names()).toHaveLength(2);
    expect(await hand(third, 2)).toEqual({ ok: true, number: 3 });
  });

  it('no entry is taken that is signed rightly and names what no answer can carry', async () => {
    expect(vectors.strange).toHaveLength(2);
    await db().execute(sql`delete from chat_identities where account_id = ${account}::uuid`);
    await db().execute(sql`delete from chat_devices where account_id = ${account}::uuid`);
    for (const entry of vectors.strange.map(bytes)) {
      expect(await hand(entry, 0)).toEqual(no('list_invalid'));
    }
    expect(await readDeviceList(db(), { accountId: account })).toBeNull();
    expect(await hand(first, 0)).toEqual({ ok: true, number: 1 });
  });

  it('says who is in a roster, as what and since when', () => {
    const { full } = JSON.parse(readFileSync(at('rosters.json'), 'utf8')) as { full: string };
    const { people } = checks.readRoster(bytes(full));
    expect(people.length).toBeGreaterThan(1);
    expect(people[0]).toEqual({
      account: expect.any(String) as string,
      role: expect.stringMatching(/^(owner|admin|member|invited)$/) as string,
      since: expect.any(Number) as number,
    });
    expect(() => checks.readRoster(bytes(full).slice(1))).toThrow();
  });

  it('a package is taken from the device that made it alone', async () => {
    await placeTablet();
    const store = async (sessionId: string, given: Uint8Array, now = NOW) => {
      const packages = [{ package: given, lastResort: true }];
      return db().transaction(async (tx) => {
        const device = await holdDeviceOfSession(tx, { accountId: account, sessionId });
        if (device === null) {
          throw new Error('This session is no device.');
        }
        return storePackages(tx, { device, packages, now });
      });
    };
    const made = bytes(vectors.package);
    const changed = made.slice();
    changed[made.length - 1] = (changed[made.length - 1] ?? 0) ^ 1;
    expect(await store(phoneSession, changed)).toEqual(no('package_invalid'));
    expect(await store(tabletSession, made)).toEqual(no('package_invalid'));
    for (const refused of [vectors.longPackage, vectors.barePackage]) {
      expect(await store(phoneSession, bytes(refused))).toEqual(no('package_invalid'));
    }
    const days = (count: number) => new Date(NOW.getTime() + count * 86_400_000);
    for (const now of [days(-100), days(100)]) {
      expect(await store(phoneSession, made, now)).toEqual(no('clock_wrong'));
    }
    expect(await store(phoneSession, made)).toEqual({ ok: true, left: 0 });
    const { expiresAt } = built.checkPackage(
      { account, device: phone, signatureKey: await keyOf(phone) },
      made,
      AT,
    );
    const [row] = await db().execute<{ at: string }>(
      sql`select extract(epoch from expires_at)::text as at from chat_key_packages
          where device_id = ${phone}::uuid`,
      'objects',
    );
    expect(Number(row?.at)).toBe(expiresAt);
  });
});

describe('a real proof of a device', () => {
  const { session, value, signature } = vectors.proof;
  const give = (sessionId: string, given = value) =>
    db().execute(
      sql`insert into chat_device_proofs (session_id, account_id, value, expires_at)
          values (${sessionId}::uuid, ${account}::uuid, ${Buffer.from(given, 'hex')}::bytea,
                  ${later(1000).toISOString()}::timestamptz)
          on conflict (session_id) do update set value = excluded.value`,
    );
  const signIn = (device: string, sessionId = session, signed = signature) =>
    db().transaction((tx) =>
      signInDevice(tx, {
        accountId: account,
        sessionId,
        device,
        signature: bytes(signed),
        now: NOW,
      }),
    );
  const deviceOf = async (sessionId: string) =>
    (await db().transaction((tx) => holdDeviceOfSession(tx, { accountId: account, sessionId })))
      ?.id;

  it('ties the session to the device whose key signed it, once', async () => {
    await give(session);
    expect(await signIn(phone)).toMatchObject({ ok: true });
    expect(await deviceOf(session)).toBe(phone);
    expect(await deviceOf(phoneSession)).toBeUndefined();
    expect(await signIn(phone)).toEqual(no('proof_invalid'));
  });

  it('counts for no other device of the account, session, value or signature', async () => {
    await placeTablet();
    await give(session);
    expect(await signIn(tablet)).toEqual(no('proof_invalid'));
    const elsewhere = randomUUID();
    await give(elsewhere);
    expect(await signIn(phone, elsewhere)).toEqual(no('proof_invalid'));
    await give(session, '00'.repeat(32));
    expect(await signIn(phone)).toEqual(no('proof_invalid'));
    await give(session);
    expect(await signIn(phone, session, '00'.repeat(signature.length / 2))).toEqual(
      no('proof_invalid'),
    );
    expect(await deviceOf(session)).toBeUndefined();
  });
});
