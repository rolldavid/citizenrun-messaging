import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../store/database.ts';
import { toDate } from '../store/params.ts';
import { NOW, later } from '../store/testing/world.ts';
import { hexOf } from './bytes.ts';
import { deviceLists, readDeviceList, readDevices } from './devices.ts';
import type { LostEntry, Replayed } from './devices.ts';
import { countPackages } from './packages.ts';
import { pairings } from './pairings.ts';
import { readQueue } from './queues.ts';
import { readEnvelopes, readQueueOfDevice } from './read.ts';
import { dropUsedOnce, markRestored } from './restore.ts';
import { issueProofValue } from './sessions.ts';
import { changeOf, person, start, textOf, two, writes } from './testing/chats.ts';
import { backupOf } from './testing/copy.ts';
import { SECONDS, deviceOf, firstPhone, host, phone, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { sessionsToWake } from './waking.ts';

// The database is put back to an earlier moment while the devices of people have gone on.

const db = protectedDatabase();
const { addEntry, replayEntry, resetIdentity } = deviceLists(host);
const { openPairing, approvePairing } = pairings(host);
const TENTH_MS = 100;

const accept = async (one: Phone, entry: Uint8Array): Promise<void> => {
  await one.core.lists.accepted(entry);
};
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
/** Another device of the person comes onto the list. */
async function letIn(one: Phone): Promise<Phone> {
  const other = await phone(one.account, 'web');
  const code = await other.core.link.show(SECONDS, await one.core.lists.ownFrom(0));
  const of = { accountId: one.account, now: NOW };
  await db().transaction((tx) =>
    openPairing(tx, {
      ...of,
      sessionId: other.session,
      request: code.request,
      offer: code.offer,
    }),
  );
  await one.core.link.read(code.text, code.offer, SECONDS);
  const { entry, answer } = await one.core.link.approve(code.request, SECONDS);
  const list = await readDeviceList(db(), { accountId: one.account });
  const done = await db().transaction((tx) =>
    approvePairing(tx, {
      ...of,
      sessionId: one.session,
      request: code.request,
      entry,
      expected: list?.number ?? 0,
      answer,
      lists: 0,
      alongside: () => Promise.resolve(7),
    }),
  );
  expect(done.ok).toBe(true);
  await accept(one, entry);
  return other;
}
async function takeOff(one: Phone, other: Phone): Promise<void> {
  const { entry } = await one.core.lists.remove(other.core.device.device, SECONDS);
  const list = await readDeviceList(db(), { accountId: one.account });
  const added = await db().transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      sessionId: one.session,
      entry,
      expected: list?.number ?? 0,
      now: NOW,
    }),
  );
  expect(added.ok).toBe(true);
  await accept(one, entry);
}

/** Every entry of an account that is stored, as the log beside the backups keeps it. */
async function logOf(account: string): Promise<LostEntry[]> {
  const rows = await db().execute<{
    identity: Uint8Array;
    number: number;
    entry: Uint8Array;
    at: string;
  }>(
    sql`select identity, number, entry, created_at as at from chat_device_lists
        where account_id = ${account}::uuid order by created_at, identity, number`,
    'objects',
  );
  return rows.map(({ identity, number, entry, at }) => ({
    accountId: account,
    identity: hexOf(identity),
    number,
    entry,
    at: toDate(at),
  }));
}
async function replay(entries: readonly LostEntry[]): Promise<Replayed[]> {
  const said: Replayed[] = [];
  for (const entry of entries) {
    said.push(await db().transaction((tx) => replayEntry(tx, { ...entry, now: NOW })));
  }
  return said;
}
const devicesOf = async (one: Phone) =>
  (await readDevices(db(), { accountId: one.account, sessionId: one.session })).map(
    ({ device, isThis }) => ({ device, isThis }),
  );
const told = (database: Db) =>
  database.execute<{ n: number }>(sql`select count(*)::int as n from test_told`, 'objects');

describe('the lists of devices after a restore', () => {
  it('have every entry again, so that a device that was taken off stays off', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const lost = await letIn(one);
    const restore = await backupOf(db());
    await takeOff(one, lost);
    const other = await letIn(one);
    const [before, log] = [
      await readDeviceList(db(), { accountId: one.account }),
      await logOf(one.account),
    ];

    await restore();
    expect(await devicesOf(one)).toHaveLength(2);
    const notes = await told(db());
    expect(await replay(log)).toEqual(['unchanged', 'unchanged', 'applied', 'applied']);
    expect(await readDeviceList(db(), { accountId: one.account })).toEqual(before);
    // The one that came since has to prove itself in its session; the first one goes on.
    const devices = await devicesOf(one);
    expect(devices).toHaveLength(2);
    expect(devices).toContainEqual({ device: one.core.device.device, isThis: true });
    expect(devices).toContainEqual({ device: other.core.device.device, isThis: false });
    // Which sessions have ended is in a log of its own: nobody is signed out or told anything here.
    expect(await told(db())).toEqual(notes);

    expect(await replay(log)).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged']);
    expect(await readDeviceList(db(), { accountId: one.account })).toEqual(before);
  });

  it('take nothing from before a new beginning, and go on after it', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const restore = await backupOf(db());
    await letIn(one);
    const anew = await phone(one.account);
    const { entry } = await anew.core.lists.reset(SECONDS);
    const input = { accountId: one.account, sessionId: anew.session, entry, now: NOW };
    const done = await db().transaction((tx) => resetIdentity(tx, { ...input, signedInAt: NOW }));
    expect(done).toEqual({ ok: true });
    const before = await readDeviceList(db(), { accountId: one.account });
    const log = await logOf(one.account);
    const ofNew = log.filter(({ identity }) => identity === before?.identity);
    const ofOld = log.filter(({ identity }) => identity !== before?.identity);

    await restore();
    expect(await replay(ofNew)).toEqual(['applied']);
    // An entry of the old list that comes late brings nobody back.
    expect(await replay(ofOld)).toEqual(['unchanged', 'unchanged']);
    expect(await readDeviceList(db(), { accountId: one.account })).toEqual(before);
    expect(await devicesOf(anew)).toEqual([{ device: anew.core.device.device, isThis: false }]);
  });

  it('take no entry before the one it follows, and none that is not signed', async () => {
    const one = await firstPhone(db());
    await withOwnGroup(one);
    const restore = await backupOf(db());
    const other = await letIn(one);
    await takeOff(one, other);
    const [, second, third] = await logOf(one.account);
    if (second === undefined || third === undefined) throw new Error('There are three entries.');
    await restore();
    expect(await replay([third])).toEqual(['gap']);
    const eve = await firstPhone(db());
    const [foreign] = await logOf(eve.account);
    const forged = { ...second, entry: foreign?.entry ?? new Uint8Array() };
    const rubbish = { ...second, entry: new Uint8Array([1, 2, 3]) };
    expect(await replay([forged, rubbish])).toEqual(['refused', 'refused']);
    expect(await devicesOf(one)).toHaveLength(1);
    expect(await replay([second, { ...second, entry: third.entry }, third])).toEqual([
      'applied',
      'refused',
      'applied',
    ]);
    const nobody = { ...second, accountId: randomUUID() };
    expect(await replay([nobody])).toEqual(['account_missing']);
  });

  it('begin for somebody who had none yet', async () => {
    const restore = await backupOf(db());
    const one = await firstPhone(db());
    const log = await logOf(one.account);
    await restore();
    expect(await replay(log)).toEqual(['account_missing']);
    await db().execute(sql`insert into users (id) values (${one.account}::uuid)`);
    expect(await replay(log)).toEqual(['applied']);
    expect(await devicesOf(one)).toEqual([{ device: one.core.device.device, isThis: false }]);
  });
});

describe('what may be used once', () => {
  it('goes, and the last resort stays', async () => {
    const one = await person(db());
    const device = await deviceOf(db(), one);
    const other = await phone(one.account, 'web');
    const code = await other.core.link.show(SECONDS, await one.core.lists.ownFrom(0));
    const of = { accountId: one.account, sessionId: one.session, now: NOW };
    await db().transaction(async (tx) => {
      await openPairing(tx, { ...of, request: code.request, offer: code.offer });
      await issueProofValue(tx, of);
    });
    const count = async (table: string) => {
      const [row] = await db().execute<{ n: number }>(
        sql`select count(*)::int as n from ${sql.identifier(table)}`,
        'objects',
      );
      return row?.n;
    };
    expect(await countPackages(db(), device.id, NOW)).toBe(2);
    const gone = await db().transaction((tx) => dropUsedOnce(tx));
    expect(gone).toMatchObject({ pairings: 1, proofs: 1 });
    expect(gone.packages).toBeGreaterThanOrEqual(2);
    expect(await countPackages(db(), device.id, NOW)).toBe(0);
    expect(await count('chat_pairings')).toBe(0);
    expect(await count('chat_device_proofs')).toBe(0);
    expect(await count('chat_key_packages')).toBeGreaterThan(0);
    expect(await db().transaction((tx) => dropUsedOnce(tx))).toEqual({
      packages: 0,
      pairings: 0,
      proofs: 0,
    });
  });
});

/** The mark in every chat, a few at a time. */
async function markAll(now: Date, chats = 2): Promise<number> {
  let after: string | null = null;
  let marked = 0;
  do {
    const input: Parameters<typeof markRestored>[1] = { now, after, chats };
    const page: Awaited<ReturnType<typeof markRestored>> = await db().transaction((tx) =>
      markRestored(tx, input),
    );
    marked += page.marked;
    after = page.next;
  } while (after !== null);
  return marked;
}
const send = async (one: Phone, chat: string) => {
  const [device, text] = [await deviceOf(db(), one), await textOf(db(), chat, one)];
  return db().transaction((tx) => writes.storeText(tx, { queueId: chat, device, text, now: NOW }));
};
const waitingFor = async (one: Phone, chat: string, after: number) => {
  const { queues } = await readEnvelopes(db(), {
    accountId: one.account,
    deviceId: one.core.device.device,
    queues: [{ chat, after }],
  });
  return queues[0];
};
const placeOf = (now: Date): number => Math.floor(now.getTime() / TENTH_MS);

describe('the mark of a restore', () => {
  it('stands above every place there ever was, and what waited comes before it', async () => {
    const { ann, ben, chat } = await two(db());
    const waiting = await send(ann, chat);
    if (!waiting.ok) throw new Error('refused');
    const restore = await backupOf(db());
    const lost = await send(ann, chat);
    if (!lost.ok) throw new Error('refused');
    await restore();
    const chats = await db().execute(sql`select 1 from chat_queues`, 'objects');
    const now = later(60_000);
    expect(await markAll(now)).toBe(chats.length);

    const mark = { place: placeOf(now), kind: 'text', bytes: null, period: 1, epoch: 1 };
    const seen = await waitingFor(ben, chat, waiting.place - 1);
    expect(seen).toMatchObject({ head: placeOf(now), ended: 0, lostChange: false });
    expect(seen?.envelopes).toMatchObject([
      { place: waiting.place, kind: 'text', bytes: expect.any(Uint8Array) as unknown },
      mark,
    ]);
    // Whoever was ahead of the backup gets it too, and asks for nothing twice.
    expect((await waitingFor(ann, chat, lost.place))?.envelopes).toMatchObject([mark]);
    const next = await send(ann, chat);
    expect(next).toMatchObject({ ok: true, place: placeOf(now) + 1 });
  });

  it('is above the places of a restore before it, also when the clock has not moved', async () => {
    const { ann, chat } = await two(db());
    const restore = await backupOf(db());
    const now = later(120_000);
    await markAll(now);
    const first = await send(ann, chat);
    if (!first.ok) throw new Error('refused');
    // Put back to before the first restore: its mark and what came after it are gone.
    await restore();
    await markAll(later(121_000));
    const second = await waitingFor(ann, chat, first.place);
    expect(second?.envelopes).toMatchObject([{ place: placeOf(now) + 10, bytes: null }]);
    await markAll(now);
    expect(await waitingFor(ann, chat, placeOf(now) + 10)).toMatchObject({
      head: placeOf(now) + 11,
    });
  });

  it('leaves the chat in its period, and gives the next one a number nobody can have', async () => {
    const { ann, ben, chat } = await two(db());
    const begin = async (period: number) => {
      const queue = await readQueue(db(), chat);
      const { invitation } = await changeOf(db(), chat, ann, { add: [ben] });
      const device = await deviceOf(db(), ann);
      const previousPlace = queue?.head ?? 0;
      const next = { period, epoch: 1, previousPlace, invitation, roster: null, text: null };
      return db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
      );
    };
    const restore = await backupOf(db());
    expect(await begin(2)).toMatchObject({ ok: true, queue: { period: 2, nextPeriod: 3 } });
    let last = 2;
    for (const at of [200_000, 201_000]) {
      await restore();
      await markAll(later(at));
      const queue = await readQueue(db(), chat);
      const { visibleTo: sees } = host.store;
      const device = await deviceOf(db(), ben);
      const of = { accountId: ben.account, deviceId: device.id, queueId: chat, sees };
      const { period, nextPeriod } = (await readQueueOfDevice(db(), of)) ?? {};
      expect({ period, nextPeriod }).toEqual({ period: 1, nextPeriod: queue?.nextPeriod });
      expect(queue?.nextPeriod).toBeGreaterThan(last);
      expect(await send(ann, chat)).toMatchObject({ ok: true });
      for (const lost of [2, last]) {
        expect(await begin(lost)).toEqual({ ok: false, code: 'period_over' });
      }
      last = queue?.nextPeriod ?? 0;
      const begun = await begin(last);
      expect(begun).toMatchObject({ ok: true, queue: { period: last, nextPeriod: last + 1 } });
      expect(await readQueueOfDevice(db(), of)).toMatchObject({ nextPeriod: null });
    }
  });

  it('wakes nobody, and is none of the texts somebody may send before an answer', async () => {
    const { ann, ben, chat } = await two(db(), 'request');
    await db().execute(
      sql`update chat_cursors set fetched_place = 99 where device_id = ${ben.core.device.device}::uuid`,
    );
    await markAll(later(180_000));
    expect(await sessionsToWake(db(), ben.account)).toEqual([]);
    const sent = [];
    for (let at = 0; at < 3; at += 1) sent.push(await send(ann, chat));
    // Three before the answer, with the one that came with the request.
    expect(sent.map((one) => (one.ok ? 'stored' : one.code))).toEqual([
      'stored',
      'stored',
      'awaiting_reply',
    ]);
  });

  it('is in the own chat too', async () => {
    const one = await person(db());
    const begun = await start(db(), one, { kind: 'own' }, []);
    if (!begun.ok) throw new Error('refused');
    await markAll(later(240_000));
    expect((await waitingFor(one, begun.queue.id, 1))?.envelopes).toHaveLength(1);
  });
});
