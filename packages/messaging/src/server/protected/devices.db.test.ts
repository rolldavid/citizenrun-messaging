import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { addPasskey, hold, keyFor } from '../../protected/testing/passkeys.ts';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { RecoverySetup, SignedEntry } from '../../protected/types.ts';
import { databaseProblems } from '../store/check.ts';
import { DAY_MS, MINUTE_MS, NOW, later, toldOf, user, waiting } from '../store/testing/world.ts';
import { deviceSignIns, holdDeviceOfSession, issueProofValue, noteDeviceSeen } from './sessions.ts';
import {
  DeviceIdTakenError,
  deviceLists,
  hasRecoveryKey,
  readDeviceList,
  readDevices,
} from './devices.ts';
import { claimPackages, countPackages, keyPackages } from './packages.ts';
import { pairings, readPairing } from './pairings.ts';
import { PROTECTED_STORE_TABLES } from './tables.ts';
import { person, ref, start } from './testing/chats.ts';
import { entryHash, makeFake, readFake } from './testing/fake-checks.ts';
import type { Entry } from './testing/fake-checks.ts';
import { SECONDS, deviceOf, firstPhone, host, phone, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';

const db = protectedDatabase();
const { addEntry, resetIdentity } = deviceLists(host);
const { openPairing, approvePairing } = pairings(host);
const { storePackages } = keyPackages(host);
const { signInDevice } = deviceSignIns(host);
/** What the old device seals for the new one; nothing here can read it. */
const SEALED = new Uint8Array([4, 2]);

/** The entry that puts a passkey's key on the list brings that key, sealed. */
const passkeyFor = (entry: Uint8Array) =>
  Buffer.from(entry).includes('"recovery_add"')
    ? { credential: new Uint8Array([1]), sealed: new Uint8Array([2]) }
    : null;

/** Hands in an entry as the device `one`; `accepted` when it was taken. */
async function hand(one: Phone, signed: SignedEntry, expected: number, session = one.session) {
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      sessionId: session,
      entry: signed.entry,
      expected,
      passkey: passkeyFor(signed.entry),
      now: NOW,
    }),
  );
  if (added.ok) {
    await one.core.lists.accepted(signed.entry);
  }
  return added;
}

/** The own group, which the old device needs to let another one in. */
async function withOwnGroup(one: Phone): Promise<void> {
  const chat = randomUUID();
  const { prepared } = await one.core.chats.start({
    chat,
    kind: 'own',
    period: 1,
    roster: [{ account: one.account, role: 'owner' }],
    packages: [],
    previousPlace: null,
    now: SECONDS,
  });
  await one.core.chats.started(chat, prepared.attempt, SECONDS);
}

async function ask(two: Phone, now = NOW) {
  const list = await readDeviceList(db(), { accountId: two.account });
  const code = await two.core.link.show(SECONDS, list?.entries ?? []);
  const opened = await db().transaction((tx) =>
    openPairing(tx, {
      accountId: two.account,
      sessionId: two.session,
      request: code.request,
      offer: code.offer,
      now,
    }),
  );
  return { code, opened };
}

/** Lets `two` in with a code, as `one`. */
async function link(
  one: Phone,
  two: Phone,
  alongside: Parameters<typeof approvePairing>[1]['alongside'] = () => Promise.resolve(7),
  lists = 0,
  gone: string | null = null,
) {
  const { code } = await ask(two);
  await one.core.link.read(code.text, code.offer, SECONDS);
  return approve(one, code.request, alongside, lists, gone);
}

/** Says yes to a code that was read; also once more, when the own group had moved. */
async function approve(
  one: Phone,
  request: string,
  alongside: Parameters<typeof approvePairing>[1]['alongside'],
  lists: number,
  gone: string | null = null,
) {
  const approval = await one.core.link.approve(request, SECONDS, gone);
  const list = await readDeviceList(db(), { accountId: one.account });
  const approved = await db().transaction((tx) =>
    approvePairing(tx, {
      accountId: one.account,
      sessionId: one.session,
      request,
      entry: approval.entry,
      expected: list?.number ?? 0,
      answer: approval.answer,
      lists,
      alongside,
      now: NOW,
    }),
  );
  if (approved.ok) {
    await one.core.lists.accepted(approval.entry);
  }
  return { approved, request, approval };
}

/** An account with two devices on its list. */
async function pair(): Promise<{ one: Phone; two: Phone }> {
  const one = await firstPhone(db());
  await withOwnGroup(one);
  const two = await phone(one.account, 'web');
  const { approved } = await link(one, two);
  expect(approved).toEqual({ ok: true, number: 2, place: 7 });
  return { one, two };
}

const sessionDevice = (one: Phone, sessionId = one.session) =>
  db().transaction((tx) => holdDeviceOfSession(tx, { accountId: one.account, sessionId }));

/** A value to sign, for a session of this account. */
const challenge = async (one: Phone, sessionId = one.session, now = NOW): Promise<Uint8Array> => {
  const input = { accountId: one.account, sessionId, now };
  const given = await db().transaction((tx) => issueProofValue(tx, input));
  return given.value;
};

async function devicesOf(one: Phone): Promise<string[]> {
  const devices = await readDevices(db(), { accountId: one.account, sessionId: one.session });
  return devices.map(({ device }) => device);
}

describe('the tables', () => {
  it('are as the rules rely on them', async () => {
    expect(await databaseProblems(db(), PROTECTED_STORE_TABLES)).toEqual([]);
  });

  it('never let an entry of a list be changed', async () => {
    const one = await firstPhone(db());
    await expect(
      db().execute(
        sql`update chat_device_lists set number = 9 where account_id = ${one.account}::uuid`,
      ),
    ).rejects.toThrow();
  });
});

describe('the list of an account', () => {
  it('begins with the entry of its first device', async () => {
    const one = await firstPhone(db());
    const list = await readDeviceList(db(), { accountId: one.account });
    expect(list).toMatchObject({ account: one.account, number: 1 });
    expect(list?.entries).toHaveLength(1);
    expect(await readDevices(db(), { accountId: one.account, sessionId: one.session })).toEqual([
      {
        device: one.core.device.device,
        deviceClass: 'ios',
        lastSeenOn: '2027-03-01',
        isThis: true,
        createdAt: NOW,
      },
    ]);
    expect(await toldOf(db(), one.account)).toEqual([{ t: 'chat_devices', u: one.account }]);
  });

  it('is null for somebody who never had a protected device', async () => {
    expect(await readDeviceList(db(), { accountId: await user(db()) })).toBeNull();
  });

  it('begins once, also when two devices begin at the same time', async () => {
    const account = await user(db());
    const both = [await phone(account), await phone(account)];
    const results = await Promise.all(
      both.map(async (one) => hand(one, await one.core.lists.first(SECONDS), 0)),
    );
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, code: 'list_changed' });
    expect(await devicesOf(both[0] as Phone)).toHaveLength(1);
  });

  it('refuses a second first entry, an entry for another account and one nobody can read', async () => {
    const one = await firstPhone(db());
    const thief = await phone(one.account);
    const first = await thief.core.lists.first(SECONDS);
    expect(await hand(thief, first, 0)).toEqual({ ok: false, code: 'list_changed' });
    expect(await hand(thief, first, 1)).toEqual({ ok: false, code: 'list_invalid' });
    const other = await phone(await user(db()));
    const entry = await one.core.lists.reset(SECONDS);
    expect(await hand(other, entry, 0)).toEqual({ ok: false, code: 'list_invalid' });
    const rubbish = { ...entry, entry: new Uint8Array([1, 2, 3]) };
    expect(await hand(other, rubbish, 0)).toEqual({ ok: false, code: 'list_invalid' });
    const huge = { ...entry, entry: new Uint8Array(16 * 1024 + 1) };
    expect(await hand(other, huge, 0)).toEqual({ ok: false, code: 'list_invalid' });
  });

  it('gives a reader the entries they do not have, and all of another identity', async () => {
    const { one } = await pair();
    const all = await readDeviceList(db(), { accountId: one.account });
    const identity = all?.identity ?? '';
    const known = { number: 1, identity };
    const rest = await readDeviceList(db(), { accountId: one.account, known });
    expect(rest?.entries).toEqual(all?.entries.slice(1));
    expect(rest?.number).toBe(2);
    const none = await readDeviceList(db(), {
      accountId: one.account,
      known: { number: 2, identity },
    });
    expect(none).toMatchObject({ number: 2, entries: [] });
    const strange = await readDeviceList(db(), {
      accountId: one.account,
      known: { number: 2, identity: 'ab' },
    });
    expect(strange?.entries).toHaveLength(2);
  });

  it('takes one of two entries with the same number', async () => {
    const { one, two } = await pair();
    const three = await phone(one.account);
    await link(one, three);
    const first = await one.core.lists.remove(two.core.device.device, SECONDS);
    // A device signs a second one only when it has given up the first.
    await one.core.lists.release(first.entry);
    const second = await one.core.lists.remove(three.core.device.device, SECONDS);
    const removals = [first, second];
    const results = await Promise.all(
      removals.map((entry) =>
        db().transaction((tx) =>
          addEntry(tx, {
            accountId: one.account,
            sessionId: one.session,
            entry: entry.entry,
            expected: 3,
            now: NOW,
          }),
        ),
      ),
    );
    expect(results).toContainEqual({ ok: true, number: 4 });
    expect(results).toContainEqual({ ok: false, code: 'list_changed' });
    expect(await devicesOf(one)).toHaveLength(2);
  });

  /** Signs what comes next on somebody's list, as the core of tests would, and hands it in. */
  const listOf = async (one: Phone) => {
    const list = await readDeviceList(db(), { accountId: one.account });
    let last = readFake<Entry>(list?.entries.at(-1) ?? new Uint8Array(), 'entry');
    const add = async (
      action: Entry['action'],
      device: string,
      deviceClass: Entry['deviceClass'] = action.startsWith('recovery_') ? 'recovery' : 'ios',
    ) => {
      const entry = makeFake({
        ...last,
        number: last.number + 1,
        previous: entryHash(last),
        action,
        device,
        deviceClass,
        by: one.core.device.device,
        touchedBy: action === 'recovery_remove' ? device : null,
        request: undefined as never,
      } as Entry);
      const { accountId, sessionId } = { accountId: one.account, sessionId: one.session };
      const added = await db().transaction((tx) =>
        addEntry(tx, {
          accountId,
          sessionId,
          entry,
          expected: last.number,
          passkey: passkeyFor(entry),
          now: NOW,
        }),
      );
      last = added.ok ? readFake<Entry>(entry, 'entry') : last;
      return added;
    };
    return { add, number: () => last.number };
  };

  it('gets no device from an entry that takes a passkey off, whatever class that names', async () => {
    const one = await firstPhone(db());
    const { add } = await listOf(one);
    const recovery = randomUUID();
    await add('recovery_add', recovery);
    expect(await add('recovery_remove', recovery, 'ios')).toMatchObject({ ok: true });
    const devices = await readDevices(db(), { accountId: one.account, sessionId: one.session });
    expect(devices).toMatchObject([{ device: one.core.device.device, isThis: true }]);
  });

  it('names no device and no recovery key by an id that no answer can carry', async () => {
    const invalid = { ok: false, code: 'list_invalid' };
    const one = await firstPhone(db());
    const { add } = await listOf(one);
    for (const id of [
      'deadbeef-dead-beef-dead-beefdeadbeef',
      '00000000-0000-0000-0000-0000000000ee',
      'ffffffff-ffff-ffff-ffff-fffffffffffe',
      '018f4e6a-7b1c-9c3d-8a4b-0123456789ab',
      '018f4e6a-7b1c-7c3d-ca4b-0123456789ab',
    ]) {
      expect(await add('recovery_add', id), id).toEqual(invalid);
      expect(await add('replace', id), id).toEqual(invalid);
      // As the first device of somebody, which needs nobody who lets it in.
      const eve = await phone(await user(db()));
      const first = await eve.core.lists.first(SECONDS);
      const made = readFake<Entry>(first.entry, 'entry');
      const entry = makeFake({ ...made, device: id, by: id } as Entry);
      expect(await hand(eve, { ...first, entry }, 0), id).toEqual(invalid);
      expect(await readDeviceList(db(), { accountId: eve.account })).toBeNull();
      const stored = db().execute(
        sql`insert into chat_devices (id, account_id, device_class, signature_key)
            values (${id}::uuid, ${eve.account}::uuid, 'ios', '\\x00')`,
      );
      await expect(stored, id).rejects.toThrow();
    }
    expect(await add('recovery_add', randomUUID())).toMatchObject({ ok: true });
  });

  it('is held to what an answer can carry whatever the check of signatures lets through', async () => {
    const strange = 'deadbeef-dead-beef-dead-beefdeadbeef';
    const lax = deviceLists({
      ...host,
      checks: {
        ...host.checks,
        checkList: (...of) => {
          const list = host.checks.checkList(...of);
          return { ...list, newest: { ...list.newest, device: strange } };
        },
      },
    });
    const eve = await phone(await user(db()));
    const { entry } = await eve.core.lists.first(SECONDS);
    const input = { accountId: eve.account, sessionId: eve.session, entry, expected: 0, now: NOW };
    expect(await db().transaction((tx) => lax.addEntry(tx, input))).toEqual({
      ok: false,
      code: 'list_invalid',
    });
  });

  it('takes no entry from more than a day ahead, and says that the clock is wrong', async () => {
    const ahead = { ok: false, code: 'list_ahead' };
    const DAY = 86_400;
    const eve = await phone(await user(db()));
    expect(await hand(eve, await eve.core.lists.first(SECONDS + DAY + 1), 0)).toEqual(ahead);
    expect(await readDeviceList(db(), { accountId: eve.account })).toBeNull();
    // The same with what the check of the entry before has left, and without it.
    for (const isKept of [true, false]) {
      const one = await firstPhone(db());
      if (!isKept) {
        await db().execute(
          sql`update chat_identities set list_state = null where account_id = ${one.account}::uuid`,
        );
      }
      const late = await one.core.lists.replace(SECONDS + DAY + 1);
      expect(await hand(one, late, 1)).toEqual(ahead);
      const reset = await one.core.lists.reset(SECONDS + DAY + 1);
      const again = await db().transaction((tx) =>
        resetIdentity(tx, {
          accountId: one.account,
          sessionId: one.session,
          entry: reset.entry,
          signedInAt: NOW,
          now: NOW,
        }),
      );
      expect(again).toEqual(ahead);
    }
  });

  it('has an end, and its last entries only take devices off', async () => {
    const { one, two } = await pair();
    const { listEntries, listReserve } = PROTECTED_LIMITS;
    const { add, number } = await listOf(one);
    let recovery = randomUUID();
    const full = { ok: false, code: 'list_full' };
    while (number() < listEntries - listReserve) {
      const action = number() % 2 === 0 ? 'recovery_add' : 'recovery_remove';
      recovery = action === 'recovery_add' ? randomUUID() : recovery;
      expect(await add(action, recovery)).toMatchObject({ ok: true });
      expect(await hasRecoveryKey(db(), one.account)).toBe(action === 'recovery_add');
    }
    expect(await add('recovery_add', randomUUID())).toEqual(full);
    expect(await add('remove', two.core.device.device)).toEqual({
      ok: true,
      number: listEntries - listReserve + 1,
    });
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
    while (number() < listEntries) {
      expect(await add('recovery_remove', recovery)).toMatchObject({ ok: true });
    }
    expect(await add('recovery_remove', recovery)).toEqual(full);
    expect(await add('recovery_remove', recovery)).toEqual(full);
  });

  it('is read whole only when nothing is known of its last entry', async () => {
    const { one } = await pair();
    const { add } = await listOf(one);
    const whole = vi.spyOn(host.checks, 'checkList');
    try {
      expect(await add('recovery_add', randomUUID())).toMatchObject({ ok: true });
      expect(whole).not.toHaveBeenCalled();
      // From a server before, and from another version of the checks.
      for (const state of [null, 'another version', null]) {
        await db().execute(
          sql`update chat_identities set list_state = ${state}::text::bytea
              where account_id = ${one.account}::uuid`,
        );
        expect(await add('recovery_remove', randomUUID())).toMatchObject({ ok: true });
        expect(whole).toHaveBeenCalledTimes(1);
        expect(await add('recovery_remove', randomUUID())).toMatchObject({ ok: true });
        expect(whole).toHaveBeenCalledTimes(1);
        whole.mockClear();
      }
    } finally {
      whole.mockRestore();
    }
  });
});

describe('a device that goes', () => {
  it('loses its session, its packages and its value in the same step', async () => {
    const { one, two } = await pair();
    const device = await deviceOf(db(), two);
    await challenge(two);
    const made = await two.core.packages.make(3, true, SECONDS);
    await db().transaction((tx) =>
      storePackages(tx, {
        device,
        packages: made.packages.map((one) => ({
          ...one,
          expiresAt: new Date(one.expiresAt * 1000),
        })),
        now: NOW,
      }),
    );
    const removal = await one.core.lists.remove(two.core.device.device, SECONDS);
    expect(await hand(one, removal, 2)).toEqual({ ok: true, number: 3 });
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
    expect(await toldOf(db(), two.session)).toEqual([{ ended: two.session }]);
    const [left] = await db().execute<{ packages: number; proofs: number }>(
      sql`select (select count(*)::int from chat_key_packages
                  where device_id = ${device.id}::uuid) as packages,
                 (select count(*)::int from chat_device_proofs
                  where session_id = ${two.session}::uuid) as proofs`,
      'objects',
    );
    expect(left).toEqual({ packages: 0, proofs: 0 });
    expect(await sessionDevice(two)).toBeNull();
  });

  it('is only taken out by a session of the device that signed it', async () => {
    const { one, two } = await pair();
    const removal = await one.core.lists.remove(two.core.device.device, SECONDS);
    expect(await hand(one, removal, 2, randomUUID())).toEqual({
      ok: false,
      code: 'device_not_active',
    });
    expect(await hand(one, removal, 2, two.session)).toEqual({
      ok: false,
      code: 'device_not_active',
    });
    expect(await devicesOf(one)).toHaveLength(2);
  });

  it('waits for what the device is doing', async () => {
    const { one, two } = await pair();
    const removal = await one.core.lists.remove(two.core.device.device, SECONDS);
    let removed: Promise<unknown> = Promise.resolve();
    await db().transaction(async (tx) => {
      const held = await holdDeviceOfSession(tx, {
        accountId: two.account,
        sessionId: two.session,
      });
      expect(held?.id).toBe(two.core.device.device);
      removed = hand(one, removal, 2);
      await waiting(db());
    });
    expect(await removed).toEqual({ ok: true, number: 3 });
  });

  it('and somebody who writes into its chat at that moment never wait for each other', async () => {
    const { one, two } = await pair();
    const chat = randomUUID();
    const gone = two.core.device.device;
    await db().execute(
      sql`insert into chat_queues (id, kind, account_id)
          values (${chat}::uuid, 'own', ${one.account}::uuid)`,
    );
    await db().execute(
      sql`insert into chat_cursors (queue_id, device_id, status)
          values (${chat}::uuid, ${gone}::uuid, 'out')`,
    );
    const removal = await one.core.lists.remove(gone, SECONDS);
    let removed: ReturnType<typeof hand> | undefined;
    // As a new period does it: first the chat is held, then every place in it changes.
    await db().transaction(async (tx) => {
      await tx.execute(sql`select 1 from chat_queues where id = ${chat}::uuid for no key update`);
      removed = hand(one, removal, 2);
      removed.catch(() => undefined);
      await waiting(db());
      await tx.execute(sql`update chat_cursors set status = 'out' where queue_id = ${chat}::uuid`);
    });
    expect(await removed).toEqual({ ok: true, number: 3 });
  });

  it('gives its place to new keys, and the session goes on with them', async () => {
    const one = await firstPhone(db());
    const before = one.core.device.device;
    const replaced = await one.core.lists.replace(SECONDS);
    expect(await hand(one, replaced, 1)).toEqual({ ok: true, number: 2 });
    const [now] = await readDevices(db(), { accountId: one.account, sessionId: one.session });
    expect(now?.device).not.toBe(before);
    expect(now?.isThis).toBe(true);
    expect(await toldOf(db(), one.session)).toEqual([]);
  });

  it('gives its place to new keys from a new session too, but not from one of another device', async () => {
    const { one, two } = await pair();
    const replaced = await one.core.lists.replace(SECONDS);
    expect(await hand(one, replaced, 2, two.session)).toEqual({
      ok: false,
      code: 'device_not_active',
    });
    const session = randomUUID();
    expect(await hand(one, replaced, 2, session)).toEqual({ ok: true, number: 3 });
    expect((await sessionDevice(one, session))?.id).toBe(one.core.device.device);
    expect(await toldOf(db(), one.session)).toEqual([{ ended: one.session }]);
    expect(await sessionDevice(one)).toBeNull();
  });
});

describe('the recovery key', () => {
  const givenBack = ({ passkey: { device, sealed }, copy }: RecoverySetup) => ({
    passkey: sealed,
    copies: [{ version: 1, sealed: keyFor(copy, device) }],
    fronts: [],
  });

  it('stands on the list and is no device, and lets a new device in without another one', async () => {
    const one = await firstPhone(db());
    const setup = await addPasskey(one.core, 1, SECONDS);
    expect(await hand(one, { ...setup, view: undefined as never }, 1)).toEqual({
      ok: true,
      number: 2,
    });
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
    const list = await readDeviceList(db(), { accountId: one.account });
    const lost = await phone(one.account, 'android');
    const back = await lost.core.recovery.restore(
      await hold(lost.core, 1, SECONDS),
      { ...givenBack(setup), entries: list?.entries ?? [] },
      SECONDS,
    );
    expect(await hand(lost, { ...back, view: undefined as never }, 2)).toEqual({
      ok: true,
      number: 3,
    });
    expect(await devicesOf(one)).toContain(lost.core.device.device);
    const mine = await readDevices(db(), { accountId: lost.account, sessionId: lost.session });
    expect(mine.find(({ isThis }) => isThis)?.device).toBe(lost.core.device.device);
  });

  it('is said to its own account, and a new identity begins without one', async () => {
    const one = await firstPhone(db());
    const has = () => hasRecoveryKey(db(), one.account);
    expect(await has()).toBe(false);
    const setup = await addPasskey(one.core, 1, SECONDS);
    await hand(one, { ...setup, view: undefined as never }, 1);
    expect(await has()).toBe(true);
    const list = await readDeviceList(db(), { accountId: one.account });
    expect(Object.keys(list ?? {}).sort()).toEqual(['account', 'entries', 'identity', 'number']);
    const again = await phone(one.account);
    const { entry } = await again.core.lists.reset(SECONDS + 60);
    await db().transaction((tx) =>
      resetIdentity(tx, {
        accountId: one.account,
        sessionId: again.session,
        entry,
        signedInAt: NOW,
        now: NOW,
      }),
    );
    expect(await has()).toBe(false);
  });

  it('comes onto no list while recovery is closed', async () => {
    const one = await firstPhone(db());
    const setup = await addPasskey(one.core, 1, SECONDS);
    await db().execute(
      sql`insert into test_switches (key, enabled) values ('protected_recovery_open', false)`,
    );
    expect(await hand(one, { ...setup, view: undefined as never }, 1)).toEqual({
      ok: false,
      code: 'protected_paused',
    });
    await db().execute(sql`delete from test_switches where key = 'protected_recovery_open'`);
    expect(await hand(one, { ...setup, view: undefined as never }, 1)).toMatchObject({ ok: true });
  });

  it('lets a device into a full list in the place of one other, which goes with its session', async () => {
    const one = await firstPhone(db());
    const setup = await addPasskey(one.core, 1, SECONDS);
    await hand(one, { ...setup, view: undefined as never }, 1);
    const back = async (number: number, gone?: string) => {
      const list = await readDeviceList(db(), { accountId: one.account });
      const comer = await phone(one.account);
      const given = {
        ...givenBack(setup),
        entries: list?.entries ?? [],
        ...(gone === undefined ? {} : { gone }),
      };
      const restored = await comer.core.recovery.restore(
        await hold(comer.core, 1, SECONDS),
        given,
        SECONDS,
      );
      const taken = await hand(comer, { ...restored, view: undefined as never }, number);
      expect(taken).toEqual({ ok: true, number: number + 1 });
      return comer;
    };
    for (let number = 2; number < 6; number += 1) await back(number);
    await expect(back(6)).rejects.toMatchObject({ code: 'too_many_devices' });
    const comer = await back(6, one.core.device.device);
    const devices = await devicesOf(one);
    expect(devices).toHaveLength(5);
    expect(devices).toContain(comer.core.device.device);
    expect(devices).not.toContain(one.core.device.device);
    expect(await sessionDevice(one)).toBeNull();
    expect(await toldOf(db(), one.session)).toEqual([{ ended: one.session }]);
  });
});

describe('a new identity', () => {
  const reset = async (one: Phone, signedInAt = later(-9 * MINUTE_MS)) => {
    const { entry } = await one.core.lists.reset(SECONDS + 60);
    return db().transaction((tx) =>
      resetIdentity(tx, {
        accountId: one.account,
        sessionId: one.session,
        entry,
        signedInAt,
        now: NOW,
      }),
    );
  };

  it('takes the place of the old one, and every other device goes with its session', async () => {
    const { one, two } = await pair();
    const before = await readDeviceList(db(), { accountId: one.account });
    const again = await phone(one.account);
    expect(await reset(again)).toEqual({ ok: true });
    const list = await readDeviceList(db(), { accountId: one.account });
    expect(list?.identity).not.toBe(before?.identity);
    expect(list?.number).toBe(1);
    expect(await devicesOf(again)).toEqual([again.core.device.device]);
    expect(await toldOf(db(), one.session)).toEqual([{ ended: one.session }]);
    expect(await toldOf(db(), two.session)).toEqual([{ ended: two.session }]);
  });

  it('needs a sign-in of the last ten minutes', async () => {
    const one = await firstPhone(db());
    const again = await phone(one.account);
    expect(await reset(again, later(-11 * MINUTE_MS))).toEqual({
      ok: false,
      code: 'sign_in_again',
    });
    expect(await devicesOf(one)).toHaveLength(1);
  });

  it('is never one that the account had before', async () => {
    const one = await firstPhone(db());
    const again = await phone(one.account);
    const { entry } = await again.core.lists.reset(SECONDS);
    const input = {
      accountId: one.account,
      sessionId: again.session,
      entry,
      signedInAt: NOW,
      now: NOW,
    };
    expect(await db().transaction((tx) => resetIdentity(tx, input))).toEqual({ ok: true });
    expect(await db().transaction((tx) => resetIdentity(tx, input))).toEqual({
      ok: false,
      code: 'list_changed',
    });
  });

  it('never takes the id of a device that somebody else has', async () => {
    const one = await firstPhone(db());
    const thief = await phone(await user(db()));
    const { entry } = await thief.core.lists.first(SECONDS);
    const { device } = one.core.device;
    const own = readFake<{ is: 'entry'; device: string; by: string }>(entry, 'entry');
    const theirs = { ...own, device, by: device };
    const stolen = makeFake(theirs);
    await expect(
      db().transaction((tx) =>
        addEntry(tx, {
          accountId: thief.account,
          sessionId: thief.session,
          entry: stolen,
          expected: 0,
          now: NOW,
        }),
      ),
    ).rejects.toBeInstanceOf(DeviceIdTakenError);
    expect(await readDeviceList(db(), { accountId: thief.account })).toBeNull();
  });
});

describe('a pairing', () => {
  it('lets the new device in, with its own session, and gives it the answer and the list', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const two = await phone(one.account, 'web');
    const { request, approval } = await link(one, two);
    const devices = await readDevices(db(), { accountId: two.account, sessionId: two.session });
    expect(devices.find(({ isThis }) => isThis)).toMatchObject({
      device: two.core.device.device,
      deviceClass: 'web',
    });
    const read = await readPairing(db(), {
      accountId: two.account,
      sessionId: two.session,
      request,
      now: NOW,
    });
    expect(read?.entries).toHaveLength(2);
    expect([...(read?.answer ?? [])]).toEqual([...approval.answer]);
    expect(read?.place).toBe(7);
  });

  it('gives its answer until twenty minutes after the code was shown, whenever it was approved', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const two = await phone(one.account, 'web');
    const { request } = await link(one, two);
    const read = (minutes: number) =>
      readPairing(db(), {
        accountId: two.account,
        sessionId: two.session,
        request,
        now: later(minutes * MINUTE_MS),
      });
    expect((await read(19))?.answer).toBeInstanceOf(Uint8Array);
    expect(await read(20)).toBeNull();
  });

  it('stores nothing at all when what goes with it is refused', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const two = await phone(one.account);
    await expect(
      link(one, two, () => Promise.reject(new Error('The change was refused.'))),
    ).rejects.toThrow('The change was refused.');
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
  });

  it('is let in by who knows the own group as it is, and moves its number itself', async () => {
    const one = await person(db());
    const begun = await start(db(), one, { kind: 'own' }, []);
    if (!begun.ok) throw new Error(begun.code);
    await withOwnGroup(one);
    const { id, lists } = begun.queue;
    const late = await link(one, await phone(one.account), undefined, lists - 1);
    expect(late.approved).toEqual({ ok: false, code: 'list_changed' });
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
    // The server has refused it for good: only then may another one be signed under its number.
    await one.core.lists.release(late.approval.entry);
    const seen: unknown[] = [];
    const place = (own: unknown) => Promise.resolve(seen.push(own));
    // The same code: the entry for it is signed, and no other may take its number.
    const { approved } = await approve(one, late.request, place, lists);
    expect(approved).toMatchObject({ ok: true });
    expect(seen).toEqual([{ id, lists: lists + 1 }]);
  });

  it('puts a device in the place of another when the list is full', async () => {
    const { one, two } = await pair();
    const others: Phone[] = [];
    for (let n = 3; n <= PROTECTED_LIMITS.devicesPerAccount; n += 1) {
      const more = await phone(one.account);
      expect((await link(one, more)).approved).toMatchObject({ ok: true, number: n });
      others.push(more);
    }
    const comer = await phone(one.account);
    const { approved, approval } = await link(one, comer, undefined, 0, two.core.device.device);
    expect(approved).toMatchObject({ ok: true });
    const devices = await devicesOf(one);
    const stay = [one, ...others, comer].map(({ core }) => core.device.device);
    expect([...devices].sort()).toEqual(stay.sort());
    // Who went lost the session, and who came has one.
    expect(await sessionDevice(two)).toBeNull();
    expect(await toldOf(db(), two.session)).toEqual([{ ended: two.session }]);
    expect(await sessionDevice(comer)).toMatchObject({ id: comer.core.device.device });
    // Such an entry too comes only as the answer to a code.
    const direct = { ...approval, view: undefined as never };
    const list = await readDeviceList(db(), { accountId: one.account });
    expect(await hand(one, direct, list?.number ?? 0)).toMatchObject({ ok: false });
  });

  it('is used once, and is over after ten minutes', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const two = await phone(one.account);
    const { request, approval } = await link(one, two);
    const again = (now: Date, which = request) =>
      db().transaction((tx) =>
        approvePairing(tx, {
          accountId: one.account,
          sessionId: one.session,
          request: which,
          entry: approval.entry,
          expected: 2,
          answer: SEALED,
          lists: 0,
          alongside: () => Promise.resolve(7),
          now,
        }),
      );
    expect(await again(NOW)).toEqual({ ok: false, code: 'pairing_over' });
    const { code } = await ask(await phone(one.account));
    expect(await again(later(11 * MINUTE_MS), code.request)).toEqual({
      ok: false,
      code: 'pairing_over',
    });
  });

  it('waits with its code when somebody else came back with a passkey within the hour', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const two = await phone(one.account);
    const { code } = await ask(two);
    await one.core.link.read(code.text, code.offer, SECONDS);
    await db().execute(
      sql`update chat_identities
          set returned_id = ${randomUUID()}::uuid,
              returned_at = ${new Date(NOW.getTime() - 55 * MINUTE_MS).toISOString()}::timestamptz
          where account_id = ${one.account}::uuid`,
    );
    const { entry, answer } = await one.core.link.approve(code.request, SECONDS);
    const at = (now: Date) =>
      db().transaction((tx) =>
        approvePairing(tx, {
          ...{ accountId: one.account, sessionId: one.session, request: code.request, now },
          ...{ entry, answer, expected: 1, lists: 0, alongside: () => Promise.resolve(7) },
        }),
      );
    expect(await at(NOW)).toEqual({ ok: false, code: 'wait_after_return', seconds: 300 });
    expect(await at(later(5 * MINUTE_MS))).toMatchObject({ ok: true, number: 2 });
  });

  it('takes no entry that answers another one, and an entry of its kind comes no other way', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const [two, three] = [await phone(one.account), await phone(one.account)];
    const { code } = await ask(two);
    const { code: other } = await ask(three);
    await one.core.link.read(code.text, code.offer, SECONDS);
    const approval = await one.core.link.approve(code.request, SECONDS);
    const approve = (request: string) =>
      db().transaction((tx) =>
        approvePairing(tx, {
          accountId: one.account,
          sessionId: one.session,
          request,
          entry: approval.entry,
          expected: 1,
          answer: SEALED,
          lists: 0,
          alongside: () => Promise.resolve(7),
          now: NOW,
        }),
      );
    expect(await approve(other.request)).toEqual({ ok: false, code: 'list_invalid' });
    const direct = { ...approval, view: undefined as never };
    expect(await hand(one, direct, 1)).toEqual({ ok: false, code: 'list_invalid' });
    expect(await approve(code.request)).toEqual({ ok: true, number: 2, place: 7 });
  });

  it('is seen by the two sides alone', async () => {
    const one = await firstPhone(db());
    const two = await phone(one.account);
    const { code } = await ask(two);
    const read = (sessionId: string, accountId = one.account) =>
      readPairing(db(), { accountId, sessionId, request: code.request, now: NOW });
    expect(await read(randomUUID())).toBeNull();
    expect(await read(one.session, await user(db()))).toBeNull();
    for (const session of [one.session, two.session]) {
      const pairing = await read(session);
      expect([...(pairing?.offer ?? [])]).toEqual([...code.offer]);
      expect(pairing).toMatchObject({ answer: null, entries: [] });
    }
  });

  it('is not opened by a device that is on the list, nor with an offer that is too large', async () => {
    const one = await firstPhone(db());
    expect((await ask(one)).opened).toEqual({ ok: false, code: 'pairing_invalid' });
    const two = await phone(one.account);
    const opened = await db().transaction((tx) =>
      openPairing(tx, {
        accountId: two.account,
        sessionId: two.session,
        request: randomUUID(),
        offer: new Uint8Array(16 * 1024 + 1),
        now: NOW,
      }),
    );
    expect(opened).toEqual({ ok: false, code: 'pairing_invalid' });
  });

  it('is one for each session and five for an account', async () => {
    const one = await firstPhone(db());
    const two = await phone(one.account);
    const first = await ask(two);
    const second = await ask(two);
    expect(second.opened.ok).toBe(true);
    const gone = await readPairing(db(), {
      accountId: one.account,
      sessionId: one.session,
      request: first.code.request,
      now: NOW,
    });
    expect(gone).toBeNull();
    for (let n = 0; n < 4; n += 1) {
      expect((await ask(await phone(one.account))).opened.ok).toBe(true);
    }
    expect((await ask(await phone(one.account))).opened).toEqual({
      ok: false,
      code: 'pairing_invalid',
    });
    expect((await ask(await phone(one.account), later(11 * MINUTE_MS))).opened.ok).toBe(true);
  });
});

describe('the device of a session', () => {
  it('is nobody’s in a session that never proved one, and in one of another account', async () => {
    const one = await firstPhone(db());
    expect(await sessionDevice(one, randomUUID())).toBeNull();
    const stranger = { ...one, account: await user(db()) };
    expect(await sessionDevice(stranger)).toBeNull();
  });

  it('is its own, and not another one of the same account', async () => {
    const { one, two } = await pair();
    expect((await sessionDevice(one))?.id).toBe(one.core.device.device);
    expect((await sessionDevice(two))?.id).toBe(two.core.device.device);
  });
});

describe('a sign-in of a device', () => {
  const proof = async (one: Phone, value: Uint8Array, session: string): Promise<Uint8Array> => {
    const { signature } = await one.core.proveDevice({ value, account: one.account, session });
    return signature;
  };
  const signIn = (
    one: Phone,
    session: string,
    signature: Uint8Array,
    { device = one.core.device.device, account = one.account, now = NOW } = {},
  ) =>
    db().transaction((tx) =>
      signInDevice(tx, { accountId: account, sessionId: session, device, signature, now }),
    );
  const no = { ok: false, code: 'proof_invalid' };

  it('makes the new session its own, and the old one has no device any more', async () => {
    const one = await firstPhone(db());
    const session = randomUUID();
    const signed = await proof(one, await challenge(one, session), session);
    expect(await signIn(one, session, signed)).toMatchObject({ ok: true });
    expect((await sessionDevice(one, session))?.id).toBe(one.core.device.device);
    expect(await sessionDevice(one)).toBeNull();
  });

  it('counts once, for ten minutes, and not after a newer value was given', async () => {
    const one = await firstPhone(db());
    const session = randomUUID();
    const first = await proof(one, await challenge(one, session), session);
    expect(await signIn(one, session, first)).toMatchObject({ ok: true });
    expect(await signIn(one, session, first)).toEqual(no);
    const second = await proof(one, await challenge(one, session), session);
    await challenge(one, session);
    expect(await signIn(one, session, second)).toEqual(no);
    const third = await proof(one, await challenge(one, session), session);
    expect(await signIn(one, session, third, { now: later(10 * MINUTE_MS) })).toEqual(no);
  });

  it('is used up by a try that fails', async () => {
    const one = await firstPhone(db());
    const session = randomUUID();
    const given = await challenge(one, session);
    expect(await signIn(one, session, makeFake({ is: 'other' }))).toEqual(no);
    expect(await signIn(one, session, await proof(one, given, session))).toEqual(no);
  });

  it('does not count for another session or another account', async () => {
    const [one, other] = [await firstPhone(db()), await firstPhone(db())];
    const [session, elsewhere] = [randomUUID(), randomUUID()];
    const signed = await proof(one, await challenge(one, session), session);
    await challenge(one, elsewhere);
    expect(await signIn(one, elsewhere, signed)).toEqual(no);
    await challenge(other, elsewhere);
    expect(await signIn(other, elsewhere, signed)).toEqual(no);
    expect(await signIn(one, elsewhere, signed, { account: other.account })).toEqual({
      ok: false,
      code: 'device_not_active',
    });
    // The value was given to one account, and the session is said to be of the other.
    const crossed = await proof(other, await challenge(one, elsewhere), elsewhere);
    expect(await signIn(other, elsewhere, crossed)).toEqual(no);
    expect(await sessionDevice(one, session)).toBeNull();
  });

  it('is refused to a device that was taken off the list', async () => {
    const { one, two } = await pair();
    const session = randomUUID();
    const signed = await proof(two, await challenge(two, session), session);
    const removal = await one.core.lists.remove(two.core.device.device, SECONDS);
    await hand(one, removal, 2);
    expect(await signIn(two, session, signed)).toEqual({ ok: false, code: 'device_not_active' });
    expect(await sessionDevice(two, session)).toBeNull();
  });
});

describe('packages', () => {
  const fill = async (one: Phone, count: number, last: boolean, now = NOW) => {
    const device = await deviceOf(db(), one);
    const made = await one.core.packages.make(count, last, SECONDS);
    const packages = made.packages.map((each) => ({
      ...each,
      expiresAt: new Date(each.expiresAt * 1000),
    }));
    return db().transaction((tx) => storePackages(tx, { device, packages, now }));
  };
  const claim = (one: Phone, input: { devices?: string[]; now?: Date } = {}) => {
    const devices = (input.devices ?? [one.core.device.device]).map((device) => ({
      account: one.account,
      device,
    }));
    return db().transaction((tx) => claimPackages(tx, { devices, now: input.now ?? NOW }));
  };
  const numbers = (claimed: { package: Uint8Array }[]) =>
    claimed.map(
      ({ package: bytes }) => readFake<{ is: 'package'; number: number }>(bytes, 'package').number,
    );

  it('go out once each, and then the last resort one again and again', async () => {
    const one = await firstPhone(db());
    expect(await fill(one, 2, true)).toEqual({ ok: true, left: 2 });
    const taken = [await claim(one), await claim(one), await claim(one), await claim(one)];
    expect(taken.flatMap(numbers).sort()).toEqual([1, 2, 3, 3]);
    expect(await countPackages(db(), one.core.device.device, NOW)).toBe(0);
  });

  it('wake the other devices when they are the first, which may have looked before', async () => {
    const one = await firstPhone(db());
    const before = await toldOf(db(), one.account);
    await fill(one, 1, true);
    const first = [...before, { t: 'chat_devices', u: one.account }];
    expect(await toldOf(db(), one.account)).toEqual(first);
    await fill(one, 1, true);
    expect(await toldOf(db(), one.account)).toEqual(first);
  });

  it('go to one of many who ask at once', async () => {
    const one = await firstPhone(db());
    await fill(one, 5, false);
    const taken = await Promise.all(Array.from({ length: 8 }, () => claim(one)));
    expect(taken.flatMap(numbers).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('are one for each device that is named, if it is that account’s', async () => {
    const { one, two } = await pair();
    await fill(one, 1, true);
    await fill(two, 1, true);
    const [mine, theirs] = [one.core.device.device, two.core.device.device];
    expect((await claim(one, { devices: [mine, theirs] })).map(({ device }) => device)).toEqual(
      [mine, theirs].sort(),
    );
    expect(await claim(one, { devices: [randomUUID()] })).toEqual([]);
    const other = await firstPhone(db());
    expect(await claim(other, { devices: [mine] })).toEqual([]);
  });

  it('are not given out when they are over', async () => {
    const one = await firstPhone(db());
    await fill(one, 1, true);
    expect(await claim(one, { now: later(85 * DAY_MS) })).toEqual([]);
  });

  it('stay ten, the newest, with one last resort one', async () => {
    const one = await firstPhone(db());
    await fill(one, 10, true);
    expect(await fill(one, 6, true)).toEqual({ ok: true, left: 10 });
    const [row] = await db().execute<{ n: number }>(
      sql`select count(*)::int as n from chat_key_packages
          where device_id = ${one.core.device.device}::uuid`,
      'objects',
    );
    expect(row?.n).toBe(11);
  });

  it('of a device whose clock is wrong are refused with that word, up to a day ahead they are taken', async () => {
    const one = await firstPhone(db());
    const device = await deviceOf(db(), one);
    const madeAt = async (seconds: number) => {
      const made = await one.core.packages.make(1, true, seconds);
      const packages = made.packages.map((each) => ({
        ...each,
        expiresAt: new Date(each.expiresAt * 1000),
      }));
      return db().transaction((tx) => storePackages(tx, { device, packages, now: NOW }));
    };
    const DAY = DAY_MS / 1000;
    for (const seconds of [SECONDS + DAY + 1, SECONDS + 3 * DAY, SECONDS - 84 * DAY]) {
      expect(await madeAt(seconds)).toEqual({ ok: false, code: 'clock_wrong' });
    }
    expect(await countPackages(db(), device.id, NOW)).toBe(0);
    expect(await madeAt(SECONDS + DAY)).toMatchObject({ ok: true });
    expect(await madeAt(SECONDS - DAY)).toMatchObject({ ok: true });
  });

  it('of another device, too many or for too long are refused, and none of them stays', async () => {
    const [one, other] = [await firstPhone(db()), await firstPhone(db())];
    const device = await deviceOf(db(), one);
    const own = await one.core.packages.make(11, false, SECONDS);
    const theirs = await other.core.packages.make(1, false, SECONDS);
    const store = (packages: { package: Uint8Array; lastResort: boolean }[]) =>
      db().transaction((tx) => storePackages(tx, { device, packages, now: NOW }));
    const all = [...own.packages, ...theirs.packages];
    const no = { ok: false, code: 'package_invalid' };
    expect(await store(all.slice(0, 11))).toEqual(no);
    expect(await store(all.slice(10))).toEqual(no);
    const endsAt = (expiresAt: number) => {
      const { account, device: id } = ref(one);
      const made = { is: 'package', account, device: id, expiresAt };
      return { package: makeFake(made), lastResort: false };
    };
    const clock = { ok: false, code: 'clock_wrong' };
    expect(await store([endsAt(SECONDS + 90 * 86_400)])).toEqual(clock);
    expect(await store([endsAt(SECONDS)])).toEqual(clock);
    expect(await countPackages(db(), device.id, NOW)).toBe(0);
    // Its end is what stands in it, whatever is said beside it.
    const short = { ...endsAt(SECONDS + 2 * 86_400), expiresAt: later(84 * DAY_MS) };
    expect(await store([short])).toEqual({ ok: true, left: 1 });
    expect(await countPackages(db(), device.id, later(2 * DAY_MS + 1_000))).toBe(0);
  });
});

it('notes the day of a device and no more', async () => {
  const one = await firstPhone(db());
  const seen = async (now: Date) => {
    await db().transaction((tx) => noteDeviceSeen(tx, one.core.device.device, now));
    const [device] = await readDevices(db(), { accountId: one.account, sessionId: one.session });
    return device?.lastSeenOn;
  };
  expect(await seen(later(DAY_MS))).toBe('2027-03-02');
  expect(await seen(NOW)).toBe('2027-03-02');
});
