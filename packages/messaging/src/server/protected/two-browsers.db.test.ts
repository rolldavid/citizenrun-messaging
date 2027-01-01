import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import * as fakeIndexedDb from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { chatsOf } from '../../protected/client/chats.ts';
import { indexedDbStore, storeNumber } from '../../protected/client/store-indexed-db.ts';
import type { IdbHost } from '../../protected/client/store-indexed-db.ts';
import type { SecondKey } from '../../protected/client/store-part.ts';
import { StoreError } from '../../protected/client/store.ts';
import type { DeviceStore } from '../../protected/client/store.ts';
import { kit } from '../../protected/testing/kit.ts';
import { addPasskey, hold } from '../../protected/testing/passkeys.ts';
import { WorldAt } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type { Uuid } from '../../protected/types.ts';
import { testDatabase } from '../store/testing/database.ts';
import { DAY_MS } from '../store/testing/world.ts';
import { deviceLists } from './devices.ts';
import { givePart, openStore, readStoresAside, setStoresAside } from './stores.ts';
import type { PartKeys } from './stores.ts';
import { checksOfTests } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { host as testHost } from './testing/world.ts';

// "Log out everywhere", from end to end: the client with a browser's store, and the rules of the server on a
// database. What was in the other browser has to be there again, all of it.

const { IDBFactory, IDBKeyRange } = fakeIndexedDb as unknown as {
  IDBFactory: new () => IdbHost['factory'];
  IDBKeyRange: IdbHost['range'];
};
const db = testDatabase({
  also: [
    new URL('./testing/schema.sql', import.meta.url),
    new URL('./testing/schema-parts.sql', import.meta.url),
  ],
});
const value = randomBytes(32);
const keys: PartKeys = { newest: 1, keyOf: (version) => (version === 1 ? value : null) };
const NAME = 'chats of ann';
const DAY = DAY_MS / 1_000;

/** Reads and writes of the browsers that are under way. */
let busy = 0;
const counted = (disk: DeviceStore): DeviceStore => {
  const during = async <T>(work: Promise<T>): Promise<T> => {
    busy += 1;
    try {
      return await work;
    } finally {
      busy -= 1;
    }
  };
  return {
    ...disk,
    get: (table, key) => during(disk.get(table, key)),
    list: (table, group, part) => during(disk.list(table, group, part)),
    write: (changes) => during(disk.write(changes)),
  };
};
/** A browser's store takes a while, other than one in memory. */
class WorldOfBrowsers extends WorldAt<Desk> {
  override async settled(): Promise<void> {
    do await super.settled();
    while (busy > 0);
  }
}
let worlds = 0;
let world: WorldOfBrowsers;
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  expect(world.office.broken).toEqual([]);
});
const now = () => new Date(world.office.now * 1_000);

/** What a browser keeps when its page is closed, and the session it is signed in with. */
class Browser {
  readonly host: IdbHost = { factory: new IDBFactory(), range: IDBKeyRange, crypto };
  readonly account: Uuid;
  session: Uuid = world.newId();
  constructor(account: Uuid) {
    this.account = account;
  }
  readonly part: SecondKey = {
    ask: ({ store, version, isFirst }) =>
      db().transaction((tx) => {
        const { account: accountId, session: sessionId } = this;
        const asked = { accountId, sessionId, store, version, isFirst, browser: null, now: now() };
        return givePart(tx, keys, asked);
      }),
  };
  async opens(second: Parameters<typeof indexedDbStore>[2] = this.part): Promise<DeviceStore> {
    return counted(await indexedDbStore(this.host, NAME, second));
  }
  async store(): Promise<Uuid> {
    const number = await storeNumber(this.host, NAME);
    if (number === null) throw new Error('This store has no part.');
    return number.store;
  }
  /** A page of it with the chats, after the store is open. */
  async page(name: string): Promise<Device> {
    const disk = await this.opens();
    return world.device('ann', name, (device) => {
      device.disk = disk;
      device.session = this.session;
    });
  }
}
/** The person signs in, and the page opens what is there. */
async function signsIn(
  browser: Browser,
  page: Device,
  second?: Parameters<Browser['opens']>[0],
): Promise<void> {
  browser.session = world.newId();
  await startsAgain(browser, page, second);
}
/** The page is loaded anew, in the session that is there. */
async function startsAgain(
  browser: Browser,
  page: Device,
  second?: Parameters<Browser['opens']>[0],
): Promise<void> {
  const disk = await browser.opens(second);
  page.session = browser.session;
  page.disk = disk;
  await page.open();
  await page.engine.sync();
  await world.settled();
}
const wordsOf = async (page: Device, chat: Uuid): Promise<string[]> =>
  (await page.reads(chat)).map((line) => line.replace(/^\w+: /, ''));

/** Ann in two browsers, both with the chat with Ben and the server's part. */
async function twoBrowsers() {
  worlds += 1;
  world = new WorldOfBrowsers(new Desk(db(), kit().start(), checksOfTests()), 0xb0 + worlds);
  const account = world.account('ann');
  await db().execute(sql`insert into users (id) values (${account}::uuid)`);
  const [here, there] = [new Browser(account), new Browser(account)];
  const [one, ben] = [await here.page('Laptop'), await world.device('ben')];
  const chat = await one.engine.begin(ben.account);
  await one.write(chat, 'hello');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  const two = await there.page('Office');
  const { text } = await chatsOf(two.engine).showCode(null);
  const { request } = await chatsOf(one.engine).readCode({ text });
  await chatsOf(one.engine).connect({ request });
  await world.pass(60);
  await one.write(chat, 'from the laptop');
  await ben.write(chat, 'from ben');
  await two.write(chat, 'from the office');
  await world.pass(60);
  // Of the texts before it was let in, a device has none.
  const before = ['from the laptop', 'from ben', 'from the office'];
  expect(await wordsOf(one, chat)).toEqual(['hello', ...before]);
  expect(await wordsOf(two, chat)).toEqual(before);
  return { account, here, there, one, two, ben, chat, before };
}
/** Pressed in one browser: every session ends, and the pages that were open with them. */
async function signsOutEverywhere(here: Browser, pages: readonly Device[]): Promise<Uuid[]> {
  const keep = await here.store();
  for (const page of pages) {
    page.kill();
    await page.disk.close();
  }
  const { stores } = await db().transaction((tx) =>
    setStoresAside(tx, {
      accountId: here.account,
      which: { keep: [keep] },
      cause: null,
      now: now(),
    }),
  );
  return stores;
}
const waiting = ({ account, session }: Browser) =>
  db().transaction((tx) =>
    readStoresAside(tx, { accountId: account, sessionId: session, now: now() }),
  );
/** To the session that the question names. */
const saysYes = async (browser: Browser, store: Uuid) => {
  const asking = (await waiting(browser)).find((one) => one.store === store);
  const input = { accountId: browser.account, sessionId: browser.session, store, now: now() };
  return db().transaction((tx) =>
    openStore(tx, { ...input, forSession: asking?.session ?? browser.session }),
  );
};

describe('two browsers, after "Log out everywhere" in one of them', () => {
  it('have all chats again after signing in, the other one with a yes of the first', async () => {
    const { here, there, one, two, ben, chat, before } = await twoBrowsers();
    expect(await signsOutEverywhere(here, [one, two])).toEqual([await there.store()]);
    // Weeks go by, and somebody writes.
    await ben.write(chat, 'while both were out');
    await world.pass(20 * DAY);

    // The one it was pressed in needs nothing but the sign-in.
    await signsIn(here, one);
    expect(await wordsOf(one, chat)).toEqual(['hello', ...before, 'while both were out']);
    // In the other one a sign-in alone is not enough: whoever has the mailbox could do that. Nothing goes.
    await expect(signsIn(there, two)).rejects.toEqual(new StoreError('part_aside'));
    expect(await waiting(there)).toEqual([]);
    const store = await there.store();
    expect(await waiting(here)).toMatchObject([{ store }]);
    expect(await saysYes(here, store)).toEqual({ ok: true });
    await startsAgain(there, two);
    await world.pass(60);
    expect(await wordsOf(two, chat)).toEqual([...before, 'while both were out']);
    // It is the same device as before, and goes on as one.
    await two.write(chat, 'from the office again');
    await ben.write(chat, 'good to have you back');
    await world.pass(60);
    const since = ['while both were out', 'from the office again', 'good to have you back'];
    expect(await wordsOf(two, chat)).toEqual([...before, ...since]);
    for (const page of [one, ben]) {
      expect(await wordsOf(page, chat)).toEqual(['hello', ...before, ...since]);
    }
  });

  it('have all chats again in the other one alone, with a passkey', async () => {
    const { account, here, there, one, two, ben, chat, before } = await twoBrowsers();
    const setup = await addPasskey(one.engine.core, 1, world.office.now);
    const { addEntry } = deviceLists({ ...testHost, checks: checksOfTests() });
    const added = await db().transaction((tx) =>
      addEntry(tx, {
        accountId: account,
        sessionId: here.session,
        entry: setup.entry,
        expected: 2,
        copy: setup.copy,
        passkey: { credential: randomBytes(16), sealed: setup.passkey.sealed },
        now: now(),
      }),
    );
    expect(added).toMatchObject({ ok: true });
    await two.engine.heardDevices();
    await world.pass(60);
    await signsOutEverywhere(here, [one, two]);
    await ben.write(chat, 'while both were out');

    // The first browser is never opened again. The page has a core without records, and the passkey is touched.
    const fresh = await world.openCore({
      ...{ account, deviceClass: 'web', keep: 'session', records: [], log: null },
    });
    await fresh.begin(world.office.now);
    const held = await hold(fresh, 1, world.office.now);
    await signsIn(there, two, {
      open: (name, sealed) => fresh.recovery.openHere(held, name, sealed, world.office.now),
    });
    await world.pass(60);
    expect(await wordsOf(two, chat)).toEqual([...before, 'while both were out']);
    // It says yes for its own store, and needs no touch from then on, as long as it stays signed in.
    const store = await there.store();
    await expect(there.opens()).rejects.toEqual(new StoreError('part_aside'));
    expect(await saysYes(there, store)).toEqual({ ok: true });
    two.kill();
    await two.disk.close();
    await startsAgain(there, two);
    expect(await wordsOf(two, chat)).toEqual([...before, 'while both were out']);
    two.kill();
    await two.disk.close();
    await expect(signsIn(there, two)).rejects.toEqual(new StoreError('part_aside'));
  });

  it('are closed in one that was cut off at its first start with a part', async () => {
    worlds += 1;
    world = new WorldOfBrowsers(new Desk(db(), kit().start(), checksOfTests()), 0xb0 + worlds);
    const account = world.account('ann');
    await db().execute(sql`insert into users (id) values (${account}::uuid)`);
    const [here, there] = [new Browser(account), new Browser(account)];
    const one = await here.page('Laptop');
    const row = { group: '', order: 1, bytes: new TextEncoder().encode('a private word') };
    const old = await indexedDbStore(there.host, NAME);
    await old.write([{ table: 'texts', key: 'a', row }]);
    await old.close();
    // The server hears the first question, and the page is closed before the second.
    let asked = 0;
    const cut = await there.opens({
      ask: (given) => {
        asked += 1;
        return asked === 1 ? there.part.ask(given) : Promise.reject(new Error('closed'));
      },
    });
    await cut.close();
    expect(await storeNumber(there.host, NAME)).toBeNull();
    const stores = await signsOutEverywhere(here, [one]);
    expect(stores).toHaveLength(1);

    // Somebody signs in there with the mailbox, again and again.
    there.session = world.newId();
    for (let time = 0; time < 3; time += 1) {
      await expect(there.opens()).rejects.toEqual(new StoreError('part_aside'));
    }
    await signsIn(here, one);
    expect(await waiting(here)).toMatchObject([{ store: stores[0] }]);
    expect(await saysYes(here, stores[0] ?? '')).toEqual({ ok: true });
    const again = await there.opens();
    expect(await again.get('texts', 'a')).toMatchObject(row);
    expect(await there.store()).toBe(stores[0]);
  });

  it('are closed for good in the other one after thirty days, and nothing is erased', async () => {
    const { here, there, one, two, chat, before } = await twoBrowsers();
    await signsOutEverywhere(here, [one, two]);
    await world.pass(30 * DAY);
    await expect(signsIn(there, two)).rejects.toEqual(new StoreError('part_over'));
    await signsIn(here, one);
    expect(await wordsOf(one, chat)).toEqual(['hello', ...before]);
    expect(await saysYes(here, await there.store())).toEqual({ ok: false, code: 'not_found' });
  });
});
