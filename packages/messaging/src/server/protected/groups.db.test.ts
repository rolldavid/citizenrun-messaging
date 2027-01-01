import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { fakeHash } from '../../protected/testing/fake-core.ts';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import { NOW, later } from '../store/testing/world.ts';
import { keyPackages } from './packages.ts';
import { noteAccountMoved, noteRoomMoved, readPeople, readQueue } from './queues.ts';
import { readEnvelopes, readInvitation, readMessagePlace, removeText } from './read.ts';
import { makeFake } from './testing/fake-checks.ts';
import {
  TOKEN,
  change,
  changeOf,
  group,
  invitationFor,
  joinRoom,
  person,
  put,
  ref,
  rosterBytes,
  rosterFor,
  say,
  secondPhone,
  textOf,
  two,
  writes,
} from './testing/chats.ts';
import { SECONDS, deviceOf, host, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { peopleAmong, peopleShared, peopleToWake, sessionsToWake } from './waking.ts';
import type { StartIn } from './write.ts';

// What keeps one person in a group from stopping the others, or from making work for all of them; and
// what a device of a group is told of its people.

const db = protectedDatabase();
const { storePackages } = keyPackages(host);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const people = async (): Promise<[Phone, Phone, Phone, Phone]> => [
  await person(db()),
  await person(db()),
  await person(db()),
  await person(db()),
];

/** While a switch of the application is off. */
async function whileClosed(part: string, work: () => Promise<void>): Promise<void> {
  await db().execute(sql`insert into test_switches (key, enabled) values (${part}, false)`);
  await work();
  await db().execute(sql`delete from test_switches where key = ${part}`);
}

const reader = (one: Phone) => ({ accountId: one.account, deviceId: one.core.device.device });

async function setRole(room: string, one: Phone, role: 'admin' | 'member'): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`update room_members set role = ${role}
          where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
    );
    await noteRoomMoved(tx, room, [one.account]);
  });
}

async function takeOut(room: string, one: Phone): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`update room_members set status = 'removed', role = 'member', ended_at = now()
          where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
    );
    await noteRoomMoved(tx, room, [one.account]);
  });
}

async function setStatus(one: Phone, status: 'active' | 'suspended' | 'deleted'): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.execute(sql`update users set status = ${status} where id = ${one.account}::uuid`);
    await noteAccountMoved(tx, one.account);
  });
}

/** A change that brings the roles of the room into the keys. */
async function changeRoles({ room, chat }: { room: string; chat: string }, by: Phone, now = NOW) {
  const roster = rosterBytes(await rosterFor(db(), room, { by: by.account }));
  const made = { ...(await changeOf(db(), chat, by)), isRenewal: false, roster };
  return put(db(), chat, by, made, now);
}

/** A new period as this device begins it now. */
async function startOf(
  { room, chat }: { room: string; chat: string },
  by: Phone,
  others: readonly Phone[],
): Promise<StartIn> {
  const queue = await readQueue(db(), chat);
  const roster = await rosterFor(db(), room, { by: by.account, isStart: true });
  return {
    period: queue?.nextPeriod ?? 1,
    epoch: 1,
    previousPlace: queue?.head ?? 0,
    invitation: await invitationFor(db(), others, roster),
    roster: null,
    text: null,
  };
}

const begin = async (chat: string, by: Phone, start: StartIn, now = NOW) => {
  const device = await deviceOf(db(), by);
  return db().transaction((tx) => writes.startPeriod(tx, { queueId: chat, device, start, now }));
};

/** What the application does in a transaction of its own after a start was refused. */
const hold = async (chat: string, by: Phone, start: StartIn, now = NOW) => {
  const device = await deviceOf(db(), by);
  return db().transaction((tx) => writes.holdForStart(tx, { queueId: chat, device, start, now }));
};

const sayAt = async (chat: string, one: Phone, now: Date) => {
  const text = await textOf(db(), chat, one);
  const device = await deviceOf(db(), one);
  return db().transaction((tx) => writes.storeText(tx, { queueId: chat, device, text, now }));
};

describe('a package', () => {
  it('that does not last a day is refused, and moves the lists of no group', async () => {
    const [owner, ben] = await people();
    const { chat } = await group(db(), [owner, ben]);
    await db().execute(
      sql`delete from chat_key_packages where device_id = ${ben.core.device.device}::uuid`,
    );
    const device = await deviceOf(db(), ben);
    const endsIn = (seconds: number) => {
      const made = { is: 'package', ...ref(ben), expiresAt: SECONDS + seconds };
      return { package: makeFake(made), lastResort: true };
    };
    const store = (seconds: number) =>
      db().transaction((tx) =>
        storePackages(tx, { device, packages: [endsIn(seconds)], now: NOW }),
      );
    const before = (await readQueue(db(), chat))?.lists;
    const { packageLastsAtLeastSeconds: day } = PROTECTED_LIMITS;
    expect(day).toBe(86_400);
    expect(await store(1)).toEqual({ ok: false, code: 'clock_wrong' });
    expect(await store(day - 1)).toEqual({ ok: false, code: 'clock_wrong' });
    expect((await readQueue(db(), chat))?.lists).toBe(before);
    expect(await store(day)).toEqual({ ok: true, left: 0 });
    expect((await readQueue(db(), chat))?.lists).toBe((before ?? 0) + 1);
  });
});

describe('a new period that a text came before', () => {
  it('holds the group for the device of whoever leads it, so that the second try goes through', async () => {
    const [owner, ben, dan] = await people();
    const made = await group(db(), [owner, ben, dan]);
    const { chat } = made;
    const first = await startOf(made, owner, [ben, dan]);
    expect(await say(db(), chat, ben)).toMatchObject({ ok: true });
    expect(await begin(chat, owner, first)).toEqual({ ok: false, code: 'epoch_over' });
    expect(await hold(chat, owner, first)).toBe(true);

    const second = await startOf(made, owner, [ben, dan]);
    const wait = { ok: false, code: 'later', afterSeconds: 60 };
    expect(await sayAt(chat, ben, later(MINUTE))).toEqual(wait);
    const change = await changeOf(db(), chat, dan);
    expect(await put(db(), chat, dan, change, later(MINUTE))).toEqual(wait);
    expect(await sayAt(chat, owner, later(MINUTE))).toMatchObject({ ok: true });
    const third = await startOf(made, owner, [ben, dan]);
    expect(await begin(chat, owner, second, later(MINUTE))).toMatchObject({ code: 'epoch_over' });
    expect(await begin(chat, owner, third, later(MINUTE))).toMatchObject({ ok: true });
    // It is over with the period, and not only when the time is.
    expect(await sayAt(chat, ben, later(MINUTE))).toMatchObject({ ok: true });
  });

  it('holds it for two minutes, and once in ten', async () => {
    const [owner, ben] = await people();
    const made = await group(db(), [owner, ben]);
    const { chat } = made;
    const start = await startOf(made, owner, [ben]);
    await say(db(), chat, ben);
    expect(await hold(chat, owner, start)).toBe(true);
    expect(await sayAt(chat, ben, later(2 * MINUTE - 1))).toMatchObject({ code: 'later' });
    expect(await sayAt(chat, ben, later(2 * MINUTE))).toMatchObject({ ok: true });
    expect(await hold(chat, owner, start, later(10 * MINUTE - 1))).toBe(false);
    expect(await sayAt(chat, ben, later(10 * MINUTE - 1))).toMatchObject({ ok: true });
    expect(await hold(chat, owner, start, later(10 * MINUTE))).toBe(true);
    expect(await sayAt(chat, ben, later(10 * MINUTE))).toMatchObject({ code: 'later' });
  });

  it('lets no other leader in between, and once begun it frees the group for all', async () => {
    const [owner, ben, dan] = await people();
    const made = await group(db(), [owner, ben, dan]);
    const { room, chat } = made;
    await setRole(room, ben, 'admin');
    const start = await startOf(made, owner, [ben, dan]);
    await say(db(), chat, dan);
    expect(await hold(chat, owner, start)).toBe(true);
    const other = await startOf(made, ben, [owner, dan]);
    expect(await begin(chat, ben, other)).toMatchObject({ code: 'later', afterSeconds: 120 });
    expect(await begin(chat, owner, await startOf(made, owner, [ben, dan]))).toMatchObject({
      ok: true,
    });
    expect(await begin(chat, ben, await startOf(made, ben, [owner, dan]))).toMatchObject({
      ok: true,
    });
  });

  it('holds nothing for a member, for a start that is refused for more than that, and for two people', async () => {
    const [owner, ben, dan] = await people();
    const made = await group(db(), [owner, ben, dan]);
    const { room, chat } = made;
    const start = await startOf(made, owner, [ben, dan]);
    // Nothing came before it.
    expect(await hold(chat, owner, start)).toBe(false);
    await say(db(), chat, dan);
    expect(await hold(chat, ben, start)).toBe(false);
    for (const wrong of [
      { period: start.period - 1 },
      { epoch: 0 },
      { previousPlace: 99 },
      { previousPlace: null },
    ]) {
      expect(await hold(chat, owner, { ...start, ...wrong })).toBe(false);
    }
    await takeOut(room, ben);
    expect(await hold(chat, ben, start)).toBe(false);
    await whileClosed('protected_start_open', async () => {
      expect(await hold(chat, owner, start)).toBe(false);
    });
    expect(await hold(chat, owner, start)).toBe(true);

    const pair = await two(db());
    await say(db(), pair.chat, pair.ben);
    const own = { ...start, period: 2, previousPlace: 1 };
    expect(await hold(pair.chat, pair.ann, own)).toBe(false);
  });
});

it('a change of roles counts for whoever makes it, also when the others have used up the hour', async () => {
  const [owner, ben, dan, eve] = await people();
  const made = await group(db(), [owner, ben, dan, eve]);
  const { room, chat } = made;
  await setRole(room, eve, 'admin');
  expect(await changeRoles(made, owner)).toMatchObject({ ok: true });
  const taken: string[] = [];
  for (const one of [ben, dan, ben, dan]) {
    for (let n = 0; n < 5; n += 1) {
      const own = { ...(await changeOf(db(), chat, one)), isRenewal: false };
      const said = await put(db(), chat, one, own);
      taken.push(said.ok ? 'ok' : said.code);
    }
  }
  expect(taken.filter((said) => said === 'ok').length).toBe(20);
  expect(taken.at(-1)).toBe('ok');
  await setRole(room, eve, 'member');
  expect(await changeRoles(made, owner)).toMatchObject({ ok: true });
  // A member gives nobody a role, so a roster saves them nothing.
  const late = later(HOUR);
  for (let n = 0; n < 20; n += 1) {
    const one = n < 10 ? ben : dan;
    const own = { ...(await changeOf(db(), chat, one)), isRenewal: false };
    expect(await put(db(), chat, one, own, late)).toMatchObject({ ok: true });
  }
  expect(await changeRoles(made, eve, late)).toMatchObject({
    code: 'too_many_changes',
  });
});

it('a group that the platform has hidden hands out nothing and wakes nobody', async () => {
  const [owner, ben, dan] = await people();
  const { room, chat } = await group(db(), [owner, ben, dan]);
  const text = await textOf(db(), chat, ben, { removeHash: fakeHash(TOKEN.join()) });
  expect(await say(db(), chat, ben, text)).toMatchObject({ ok: true });
  const sees = host.store.visibleTo;
  const look = async () => ({
    envelopes: (await readEnvelopes(db(), { ...reader(dan), queues: [{ chat, after: 0 }] })).queues
      .length,
    invitation:
      (await readInvitation(db(), { ...reader(dan), queueId: chat, place: 1 })) === null ? 0 : 1,
    place: await readMessagePlace(db(), { accountId: dan.account, message: text.message }),
    wakes: (await sessionsToWake(db(), dan.account)).length,
    told: (await db().transaction((tx) => peopleToWake(tx, { queueId: chat, from: ben.account })))
      .length,
    shared: (await peopleShared(db(), { ...reader(dan), people: [owner.account], sees })).size,
    among: (await peopleAmong(db(), { queueId: chat, people: [dan.account] })).length,
  });
  const open = { envelopes: 1, invitation: 1, place: 2, wakes: 1, told: 2, shared: 1, among: 1 };
  expect(await look()).toEqual(open);
  const setState = (state: string) =>
    db().execute(sql`update rooms set state = ${state} where id = ${room}::uuid`);
  await setState('hidden');
  expect(await look()).toEqual({
    envelopes: 0,
    invitation: 0,
    place: null,
    wakes: 0,
    told: 0,
    shared: 0,
    among: 0,
  });
  // Whoever wrote something can still take it away.
  const away = { queueId: chat, message: text.message, tokenHash: text.removeHash };
  await db().transaction((tx) => removeText(tx, { ...reader(ben), ...away }));
  await setState('open');
  expect(await look()).toEqual({ ...open, wakes: 0 });
});

describe('the people of a group', () => {
  const ask = (chat: string, viewer: Phone, known: number | null, now = NOW) =>
    readPeople(db(), chat, known, { viewer: viewer.account, now, onlyMoved: true });

  it('are only those who moved since, when a device asks so', async () => {
    const [owner, ben, dan, eve] = await people();
    const { room, chat } = await group(db(), [owner, ben, dan]);
    const whole = await ask(chat, ben, null);
    expect(whole?.people).toHaveLength(3);
    expect(whole).not.toHaveProperty('gone');

    await joinRoom(db(), room, eve.account);
    const known = (await readQueue(db(), chat))?.lists ?? 0;
    await secondPhone(db(), dan);
    const one = await ask(chat, ben, known);
    expect(one?.lists).toBeGreaterThan(known);
    // Whoever moved with the very number it knows comes along: it may have read in between.
    expect(one?.people.map(({ account }) => account).sort()).toEqual(
      [dan.account, eve.account].sort(),
    );
    expect(one).toMatchObject({ gone: [], count: 4 });
    expect(one?.people.find(({ account }) => account === dan.account)).toMatchObject({
      role: 'member',
      listNumber: 2,
    });

    const next = one?.lists ?? 0;
    await takeOut(room, eve);
    const two = await ask(chat, ben, next);
    expect(two?.people.map(({ account }) => account)).toEqual([dan.account]);
    expect(two).toMatchObject({ gone: [eve.account], count: 3 });
    expect(await ask(chat, ben, two?.lists ?? 0)).toBeNull();
    // Without the word for it everybody is named, as before.
    const old = await readPeople(db(), chat, next, { viewer: ben.account, now: NOW });
    expect(old?.people).toHaveLength(3);
    expect(old).not.toHaveProperty('gone');
  });

  it('are all of them when the server does not know who moved', async () => {
    const [owner, ben, dan] = await people();
    const { room, chat } = await group(db(), [owner, ben, dan]);
    const known = (await readQueue(db(), chat))?.lists ?? 0;
    await say(db(), chat, owner);
    await db().transaction((tx) => noteRoomMoved(tx, room));
    await db().transaction((tx) => noteRoomMoved(tx, room, [ben.account]));
    expect((await ask(chat, ben, known))?.people).toHaveLength(3);
  });

  it('a role that only the keys gave comes along with the next move', async () => {
    const [owner, ben, dan] = await people();
    const made = await group(db(), [owner, ben, dan]);
    const { room, chat } = made;
    await setRole(room, ben, 'admin');
    await setRole(room, dan, 'member');
    const known = (await readQueue(db(), chat))?.lists ?? 0;
    const before = await ask(chat, dan, known - 1);
    expect(before?.people.find(({ account }) => account === ben.account)).toMatchObject({
      role: 'admin',
      since: null,
    });
    expect(await changeRoles(made, owner)).toMatchObject({ ok: true });
    await setRole(room, dan, 'member');
    const news = await ask(chat, dan, known);
    const now = news?.people.find(({ account }) => account === ben.account);
    expect(now).toMatchObject({ role: 'admin', since: 2 });
  });

  it('two people are always both named', async () => {
    const { ann, chat } = await two(db());
    const known = (await readQueue(db(), chat))?.lists ?? 0;
    await secondPhone(db(), ann);
    const news = await ask(chat, ann, known);
    expect(news?.people).toHaveLength(2);
    expect(news).not.toHaveProperty('gone');
  });

  it('a suspension is told to whoever leads it and to no member', async () => {
    const [owner, ben, dan] = await people();
    const { room, chat } = await group(db(), [owner, ben, dan]);
    const of = async (viewer: Phone) => {
      const answer = await readPeople(db(), chat, null, { viewer: viewer.account, now: NOW });
      return answer?.people.find(({ account }) => account === dan.account);
    };
    const before = await of(ben);
    expect(before).not.toHaveProperty('isSuspended');
    await setStatus(dan, 'suspended');
    expect(await of(ben)).toEqual(before);
    expect(await of(owner)).toMatchObject({ isClosed: false, isSuspended: true });
    // One of their devices that is not in the keys is none that could come in, for whatever reason.
    await change(db(), chat, owner, { remove: [ref(dan)] });
    expect(await of(ben)).toMatchObject({ devices: [], absent: [dan.core.device.device] });
    await setRole(room, ben, 'admin');
    expect(await of(ben)).toMatchObject({ isSuspended: true });
    // Somebody who is gone for good is no secret.
    await setRole(room, ben, 'member');
    await setStatus(dan, 'deleted');
    expect(await of(ben)).toMatchObject({ isClosed: true, isSuspended: false });
  });
});

it('a lost device is taken out of a group while sending is switched off', async () => {
  const [owner, ben, dan] = await people();
  const { chat } = await group(db(), [owner, ben, dan]);
  const text = await textOf(db(), chat, ben, { envelope: randomBytes(9) });
  await secondPhone(db(), dan);
  await whileClosed('protected_groups_open', async () => {
    expect(await say(db(), chat, ben, text)).toMatchObject({
      code: 'cannot_write',
      refusal: { reason: 'paused' },
    });
    await db().execute(
      sql`update chat_devices set status = 'removed', removed_at = now(), session_id = null
          where id = ${dan.core.device.device}::uuid`,
    );
    await db().transaction((tx) => noteAccountMoved(tx, dan.account));
    expect(await change(db(), chat, ben, { remove: [ref(dan)] })).toMatchObject({ ok: true });
    await whileClosed('protected_changes_open', async () => {
      expect(await change(db(), chat, ben)).toMatchObject({ code: 'protected_paused' });
    });
  });
});
