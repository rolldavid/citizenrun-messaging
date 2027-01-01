import * as fakeIndexedDb from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeCores } from '../testing/fake-core.ts';
import { fromUtf8, toUtf8 } from './bytes.ts';
import { AskedError, oneOfMany, processLocks } from './one-of-many.ts';
import type { Channel, OneOfMany } from './one-of-many.ts';
import type { IdbDatabase, IdbHost } from './store-indexed-db.ts';
import { removeEndedSession, tabSession } from './store-tab.ts';
import type { TabStorage } from './store-tab.ts';
import { STORE_VERSION, TABLES } from './store.ts';
import type { DeviceStore } from './store.ts';

// "Only for now": what outlasts a reload, and what does not outlast the tab.

const { IDBFactory, IDBKeyRange } = fakeIndexedDb as unknown as {
  IDBFactory: new () => IdbHost['factory'];
  IDBKeyRange: IdbHost['range'];
};
const { BroadcastChannel } = globalThis as unknown as {
  BroadcastChannel: new (name: string) => Channel;
};

function tabStorage(): TabStorage & { held: Map<string, string> } {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key) => held.get(key) ?? null,
    setItem: (key, value) => {
      held.set(key, value);
    },
    removeItem: (key) => {
      held.delete(key);
    },
  };
}
function browser() {
  const factory = new IDBFactory();
  return {
    factory,
    tab: (storage: TabStorage = tabStorage()) => {
      const host = { factory, range: IDBKeyRange, crypto, storage };
      return { storage, host, session: tabSession(host) };
    },
  };
}
const write = (store: DeviceStore, key: string, words: string): Promise<void> =>
  store.write([
    { table: 'texts', key, row: { group: 'x', order: 1, bytes: toUtf8(words) } },
    { table: 'core', key, row: { group: '', order: 0, bytes: toUtf8(`core ${words}`) } },
  ]);
const read = async (store: DeviceStore, key: string): Promise<(string | null)[]> =>
  Promise.all(
    (['texts', 'core'] as const).map(async (table) => {
      const row = await store.get(table, key);
      return row === null ? null : fromUtf8(row.bytes);
    }),
  );
/** Every row as it lies in the browser. */
async function lying(factory: IdbHost['factory']): Promise<string[]> {
  const seen = { isThere: true };
  const database = await new Promise<IdbDatabase>((resolve, reject) => {
    const request = factory.open('private-chats-session', STORE_VERSION);
    request.onerror = () => {
      reject(new Error('The rows were not opened.'));
    };
    request.onupgradeneeded = () => {
      seen.isThere = false;
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
  });
  if (!seen.isThere) {
    database.close();
    factory.deleteDatabase('private-chats-session');
    return [];
  }
  const found: string[] = [];
  for (const table of TABLES) {
    const store = database.transaction([table], 'readonly').objectStore(table) as unknown as {
      getAll: () => { result: { key: string; bytes: Uint8Array }[]; onsuccess: unknown };
    };
    const request = store.getAll();
    await new Promise<void>((resolve) => {
      request.onsuccess = () => {
        resolve();
      };
    });
    found.push(
      ...request.result.map(({ key, bytes }) => `${table} ${key} ${String.fromCharCode(...bytes)}`),
    );
  }
  database.close();
  return found;
}

describe('a session of one tab', () => {
  it('goes on after a reload', async () => {
    const { tab } = browser();
    const { storage, session } = tab();
    const store = await session.open();
    await write(store, 'a', 'hello');
    expect(store).toMatchObject({ lasts: true, isSealed: true });
    // The page goes without a word: nothing is closed.
    const again = await tab(storage).session.open();
    expect(await read(again, 'a')).toEqual(['hello', 'core hello']);
  });

  it('leaves nothing that can be read, not even a record of the core', async () => {
    const { tab, factory } = browser();
    const { storage, session } = tab();
    const store = await session.open();
    await write(store, 'a', 'a word nobody reads');
    await store.close();
    const rows = await lying(factory);
    expect(rows).toHaveLength(3);
    expect(rows.join()).not.toMatch(/nobody|word/);
    // Nor is the key among them, which is in the storage of the tab alone.
    expect((storage as ReturnType<typeof tabStorage>).held.size).toBe(1);
  });

  it('ends with the tab, and the next one takes away what is left', async () => {
    const { tab, factory } = browser();
    const store = await tab().session.open();
    await write(store, 'a', 'hello');
    await store.close();
    const next = await tab().session.open();
    expect(await read(next, 'a')).toEqual([null, null]);
    await next.close();
    expect(await lying(factory)).toHaveLength(1);
  });

  it('begins anew when the browser kept the key and not the rows', async () => {
    const { tab } = browser();
    const { storage, session } = tab();
    await write(await session.open(), 'a', 'hello');
    const other = browser();
    const again = await other.tab(storage).session.open();
    expect(await read(again, 'a')).toEqual([null, null]);
    await write(again, 'b', 'new');
    expect(await read(await other.tab(storage).session.open(), 'b')).toEqual(['new', 'core new']);
    expect(await read(await tab(storage).session.open(), 'a')).toEqual([null, null]);
  });

  it('is gone at once when the person signs out', async () => {
    const { tab, factory } = browser();
    const { storage, session } = tab();
    const store = await session.open();
    await write(store, 'a', 'hello');
    await store.erase();
    expect((storage as ReturnType<typeof tabStorage>).held.size).toBe(0);
    expect(await lying(factory)).toEqual([]);
  });

  it('keeps everything in memory where a tab may keep nothing', async () => {
    const { tab } = browser();
    const never = (): never => {
      throw new Error('SecurityError');
    };
    const { session } = tab({ getItem: never, setItem: never, removeItem: never });
    const store = await session.open();
    expect(store.lasts).toBe(false);
    expect(session.give()).toBeNull();
    session.take('something');
  });

  it('holds a core whose own key outlives it', async () => {
    const { tab } = browser();
    const { storage, session } = tab();
    const input = { account: 'ann', deviceClass: 'web', keep: 'trusted', log: null } as const;
    const openCore = fakeCores();
    const store = await session.open();
    const { writes } = await (await openCore({ ...input, records: [] })).begin(1);
    await store.write(
      writes.map(({ key, value }) => ({
        table: 'core',
        key,
        row: value === null ? null : { group: '', order: 0, bytes: value },
      })),
    );
    const records = await (await tab(storage).session.open()).list('core', '');
    expect(records.map(({ key }) => key)).toEqual(writes.map(({ key }) => key).sort());
  });
});

describe('several tabs', () => {
  const open: OneOfMany[] = [];
  afterEach(async () => {
    for (const page of open.splice(0)) await page.close();
  });
  let count = 0;
  function world() {
    const { tab, factory } = browser();
    const locks = processLocks();
    const name = `chats of ann ${(count += 1)}`;
    const page = (storage = tabStorage()) => {
      const { session, host } = tab(storage);
      const one = oneOfMany({
        host: {
          locks,
          openChannel: (channel) => new BroadcastChannel(channel),
          newId: () => String((count += 1)),
          // Nothing is asked here that has an end.
          later: () => () => undefined,
        },
        name,
        shared: session,
        open: async () => {
          const store = await session.open();
          return {
            answer: async (question, words) => {
              if (question === 'write') return write(store, 'a', words as string);
              if (question === 'read') return read(store, 'a');
              throw new AskedError('unknown_question');
            },
            close: () => store.close(),
          };
        },
        onNews: () => undefined,
      });
      open.push(one);
      return Object.assign(one, { storage, host });
    };
    return { page, locks, name, factory };
  }

  it('work through the first, and go on when it is reloaded or closed', async () => {
    const { page } = world();
    const first = page();
    await first.ask('write', 'hello');
    const second = page();
    expect(await second.ask('read', null)).toEqual(['hello', 'core hello']);
    expect([first.isHolder(), second.isHolder()]).toEqual([true, false]);
    await first.close();
    expect(await second.ask('read', null)).toEqual(['hello', 'core hello']);
    expect(second.isHolder()).toBe(true);
    // The first comes back from its reload.
    const again = page(first.storage);
    expect(await again.ask('read', null)).toEqual(['hello', 'core hello']);
    await second.close();
    expect(await again.ask('read', null)).toEqual(['hello', 'core hello']);
  });

  it('end the session with the last of them', async () => {
    const { page } = world();
    const [first, second] = [page(), page()];
    await first.ask('write', 'hello');
    await second.ask('read', null);
    await first.close();
    await second.close();
    expect(await page().ask('read', null)).toEqual([null, null]);
  });

  it('are left alone when what has ended is taken away', async () => {
    const { page, locks, name, factory } = world();
    const first = page();
    await first.ask('write', 'hello');
    const other = browser().tab();
    const clean = (storage: TabStorage): Promise<void> =>
      removeEndedSession({ factory, storage, locks }, name);
    await clean(other.storage);
    expect(await first.ask('read', null)).toEqual(['hello', 'core hello']);
    await first.close();
    // The tab itself may be on its way back.
    await clean(first.storage);
    expect(await lying(factory)).toHaveLength(3);
    await clean(other.storage);
    expect(await lying(factory)).toEqual([]);
  });
});
