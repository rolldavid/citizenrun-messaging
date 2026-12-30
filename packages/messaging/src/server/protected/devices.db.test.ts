import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { DeviceActName, SignedEntry } from '../../protected/types.ts';
import { databaseProblems } from '../store/check.ts';
import { DAY_MS, MINUTE_MS, NOW, later, toldOf, user, waiting } from '../store/testing/world.ts';
import { noteDeviceSeen, signedActs } from './acts.ts';
import { DeviceIdTakenError, deviceLists, readDeviceList, readDevices } from './devices.ts';
import { claimPackages, countPackages, keyPackages } from './packages.ts';
import { pairings, readPairing } from './pairings.ts';
import { PROTECTED_STORE_TABLES } from './tables.ts';
import { makeFake, readFake } from './testing/fake-checks.ts';
import {
  SECONDS,
  actOf,
  firstPhone,
  host,
  phone,
  protectedDatabase,
  sign,
} from './testing/world.ts';
import type { Phone } from './testing/world.ts';

const db = protectedDatabase();
const { addEntry, resetIdentity, confirmList } = deviceLists(host);
const { openPairing, approvePairing } = pairings(host);
const { storePackages } = keyPackages(host);
const { takeAct } = signedActs(host);

/** Hands in an entry as the device `one`; `accepted` when it was taken. */
async function hand(one: Phone, signed: SignedEntry, expected: number, session = one.session) {
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      sessionId: session,
      entry: signed.entry,
      expected,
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
  await one.core.chats.open(
    { chat, period: 1, place: 1, kind: 'change', message: null, bytes: prepared.change },
    SECONDS,
  );
}

async function ask(two: Phone, now = NOW) {
  const code = await two.core.link.show(SECONDS);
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
async function link(one: Phone, two: Phone, alongside = async (): Promise<void> => {}) {
  const { code } = await ask(two);
  await one.core.link.read(code.text, code.offer, SECONDS);
  const approval = await one.core.link.approve(code.request, SECONDS);
  const list = await readDeviceList(db(), { accountId: one.account });
  const approved = await db().transaction((tx) =>
    approvePairing(tx, {
      accountId: one.account,
      sessionId: one.session,
      request: code.request,
      entry: approval.entry,
      expected: list?.number ?? 0,
      answer: approval.answer,
      alongside,
      now: NOW,
    }),
  );
  if (approved.ok) {
    await one.core.lists.accepted(approval.entry);
  }
  return { approved, request: code.request, approval };
}

/** An account with two devices on its list. */
async function pair(): Promise<{ one: Phone; two: Phone }> {
  const one = await firstPhone(db());
  await withOwnGroup(one);
  const two = await phone(one.account, 'web');
  const { approved } = await link(one, two);
  expect(approved).toEqual({ ok: true, number: 2 });
  return { one, two };
}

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
    expect(list).toMatchObject({ account: one.account, number: 1, confirmation: null });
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
    const removals = [
      await one.core.lists.remove(two.core.device.device, SECONDS),
      await one.core.lists.remove(three.core.device.device, SECONDS),
    ];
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
});

describe('a device that goes', () => {
  it('loses its session, its packages and its challenge in the same step', async () => {
    const { one, two } = await pair();
    const device = await actOf(db(), two);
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
    const [left] = await db().execute<{ packages: number; challenges: number }>(
      sql`select (select count(*)::int from chat_key_packages
                  where device_id = ${device.id}::uuid) as packages,
                 (select count(*)::int from chat_challenges
                  where session_id = ${two.session}::uuid) as challenges`,
      'objects',
    );
    expect(left).toEqual({ packages: 0, challenges: 0 });
    const act = await sign(db(), two, { act: 'packages', body: '{}' });
    const after = await db().transaction((tx) =>
      takeAct(tx, { accountId: two.account, sessionId: two.session, ...act, now: NOW }),
    );
    expect(after).toEqual({ ok: false, code: 'device_not_active' });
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

  it('waits for an act of the device that is under way', async () => {
    const { one, two } = await pair();
    const act = await sign(db(), two, { act: 'fetched', body: '{}' });
    const removal = await one.core.lists.remove(two.core.device.device, SECONDS);
    let removed: Promise<unknown> = Promise.resolve();
    await db().transaction(async (tx) => {
      const input = { accountId: two.account, sessionId: two.session, ...act, now: NOW };
      expect(await takeAct(tx, input)).toMatchObject({ ok: true });
      removed = hand(one, removal, 2);
      await waiting(db());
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
});

describe('the recovery key', () => {
  it('stands on the list and is no device, and lets a new device in without another one', async () => {
    const one = await firstPhone(db());
    const secret = { type: 'prf', credential: 'YQ', output: new Uint8Array(32) } as const;
    const setup = await one.core.recovery.create(secret, SECONDS);
    expect(await hand(one, { ...setup, view: undefined as never }, 1)).toEqual({
      ok: true,
      number: 2,
    });
    expect(await devicesOf(one)).toEqual([one.core.device.device]);
    const list = await readDeviceList(db(), { accountId: one.account });
    const lost = await phone(one.account, 'android');
    const back = await lost.core.recovery.restore(
      secret,
      { head: setup.head, index: setup.index, entries: list?.entries ?? [] },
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

describe('a confirmation', () => {
  const confirm = (one: Phone, confirmation: Uint8Array) =>
    db().transaction((tx) => confirmList(tx, { accountId: one.account, confirmation, now: NOW }));

  it('is kept when it is of the list as it stands, and never replaces a later one', async () => {
    const one = await firstPhone(db());
    const old = await one.core.lists.confirm(SECONDS - 500);
    const newest = await one.core.lists.confirm(SECONDS - 100);
    expect(await confirm(one, newest.confirmation)).toEqual({ ok: true });
    expect(await confirm(one, old.confirmation)).toEqual({ ok: true });
    const list = await readDeviceList(db(), { accountId: one.account });
    expect(list?.confirmedAt).toEqual(later(-100_000));
  });

  it('of an older list, or of somebody else, is refused', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const old = await one.core.lists.confirm(SECONDS);
    await link(one, await phone(one.account));
    expect(await confirm(one, old.confirmation)).toEqual({ ok: false, code: 'list_changed' });
    const other = await firstPhone(db());
    const theirs = await other.core.lists.confirm(SECONDS);
    expect(await confirm(one, theirs.confirmation)).toEqual({ ok: false, code: 'list_invalid' });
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
          answer: approval.answer,
          alongside: () => Promise.resolve(),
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
          answer: approval.answer,
          alongside: () => Promise.resolve(),
          now: NOW,
        }),
      );
    expect(await approve(other.request)).toEqual({ ok: false, code: 'list_invalid' });
    const direct = { ...approval, view: undefined as never };
    expect(await hand(one, direct, 1)).toEqual({ ok: false, code: 'list_invalid' });
    expect(await approve(code.request)).toEqual({ ok: true, number: 2 });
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
        offer: new Uint8Array(32 * 1024 + 1),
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

describe('a signed act', () => {
  const take = async (
    one: Phone,
    signed: Awaited<ReturnType<typeof sign>>,
    change: { act?: DeviceActName; body?: string; chat?: string; count?: number; now?: Date } = {},
    sessionId = one.session,
  ) =>
    db().transaction((tx) =>
      takeAct(tx, { accountId: one.account, sessionId, ...signed, now: NOW, ...change }),
    );

  it('counts once, for the act, the body and the chat it was made for', async () => {
    const one = await firstPhone(db());
    const chat = randomUUID();
    const signed = await sign(db(), one, { act: 'change', chat, body: '{"a":1}' });
    const no = { ok: false, code: 'act_invalid' };
    expect(await take(one, signed, { act: 'period' })).toEqual(no);
    const next = await sign(db(), one, { act: 'change', chat, body: '{"a":1}' });
    expect(await take(one, next, { body: '{"a":2}' })).toEqual(no);
    const third = await sign(db(), one, { act: 'change', chat, body: '{"a":1}' });
    expect(await take(one, third, { chat: randomUUID() })).toEqual(no);
    const good = await sign(db(), one, { act: 'change', chat, body: '{"a":1}' });
    expect(await take(one, good)).toMatchObject({ ok: true });
    expect(await take(one, good)).toEqual(no);
  });

  it('is over with its challenge, after ten minutes or when a new one was given', async () => {
    const one = await firstPhone(db());
    const old = await sign(db(), one, { act: 'fetched', body: '{}' });
    expect(await take(one, old, { now: later(11 * MINUTE_MS) })).toEqual({
      ok: false,
      code: 'act_invalid',
    });
    await sign(db(), one, { act: 'fetched', body: '{}' });
    expect(await take(one, old)).toEqual({ ok: false, code: 'act_invalid' });
  });

  it('of a device that signed in anew ties it to that session', async () => {
    const one = await firstPhone(db());
    const back = { ...one, session: randomUUID() };
    await actOf(db(), back);
    const [device] = await readDevices(db(), { accountId: one.account, sessionId: back.session });
    expect(device?.isThis).toBe(true);
  });

  it('is nobody else’s: a session of the account without the keys gets nothing', async () => {
    const one = await firstPhone(db());
    const thief = await phone(one.account);
    const signed = await sign(db(), thief, { act: 'packages', body: '{}' });
    const asOwner = { ...signed, device: one.core.device.device };
    expect(await take(thief, signed)).toEqual({ ok: false, code: 'device_not_active' });
    expect(await take(thief, asOwner)).toEqual({ ok: false, code: 'act_invalid' });
  });
});

describe('packages', () => {
  const fill = async (one: Phone, count: number, last: boolean, now = NOW) => {
    const device = await actOf(db(), one);
    const made = await one.core.packages.make(count, last, SECONDS);
    const packages = made.packages.map((each) => ({
      ...each,
      expiresAt: new Date(each.expiresAt * 1000),
    }));
    return db().transaction((tx) => storePackages(tx, { device, packages, now }));
  };
  const claim = (one: Phone, input: { devices?: string[]; except?: string; now?: Date } = {}) =>
    db().transaction((tx) =>
      claimPackages(tx, {
        accountId: one.account,
        devices: input.devices ?? null,
        except: input.except ?? null,
        now: input.now ?? NOW,
      }),
    );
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

  it('go to one of many who ask at once', async () => {
    const one = await firstPhone(db());
    await fill(one, 5, false);
    const taken = await Promise.all(Array.from({ length: 8 }, () => claim(one)));
    expect(taken.flatMap(numbers).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('are one for each device, for those named, and never for the device that asks', async () => {
    const { one, two } = await pair();
    await fill(one, 1, true);
    await fill(two, 1, true);
    expect(await claim(one)).toHaveLength(2);
    const [mine, theirs] = [one.core.device.device, two.core.device.device];
    expect((await claim(one, { except: mine })).map(({ device }) => device)).toEqual([theirs]);
    expect((await claim(one, { devices: [mine] })).map(({ device }) => device)).toEqual([mine]);
    expect(await claim(one, { devices: [randomUUID()] })).toEqual([]);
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

  it('of another device, too many or for too long are refused, and none of them stays', async () => {
    const [one, other] = [await firstPhone(db()), await firstPhone(db())];
    const device = await actOf(db(), one);
    const own = await one.core.packages.make(11, false, SECONDS);
    const theirs = await other.core.packages.make(1, false, SECONDS);
    const at = (seconds: number) => new Date(seconds * 1000);
    const store = (packages: { package: Uint8Array; lastResort: boolean; expiresAt: Date }[]) =>
      db().transaction((tx) => storePackages(tx, { device, packages, now: NOW }));
    const all = [...own.packages, ...theirs.packages].map((each) => ({
      ...each,
      expiresAt: at(each.expiresAt),
    }));
    const no = { ok: false, code: 'package_invalid' };
    expect(await store(all.slice(0, 11))).toEqual(no);
    expect(await store(all.slice(10))).toEqual(no);
    const [first] = all;
    if (first === undefined) {
      throw new Error('No package was made.');
    }
    expect(await store([{ ...first, expiresAt: later(90 * DAY_MS) }])).toEqual(no);
    expect(await store([{ ...first, expiresAt: NOW }])).toEqual(no);
    expect(await countPackages(db(), device.id, NOW)).toBe(0);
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
