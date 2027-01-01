import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as fakeIndexedDb from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeCores } from '../testing/fake-core.ts';
import { fromUtf8, toUtf8 } from './bytes.ts';
import { indexedDbStore } from './store-indexed-db.ts';
import type { IdbDatabase, IdbHost } from './store-indexed-db.ts';
import { memoryStore } from './store-memory.ts';
import { coreSealer, sealedStore } from './store-sealed.ts';
import type { Sealer } from './store-sealed.ts';
import { sqliteStore } from './store-sqlite.ts';
import type { SqliteConnection } from './store-sqlite.ts';
import { STORE_VERSION, StoreError } from './store.ts';
import type { DeviceStore, StoreChange, StoreRow } from './store.ts';

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const put = (
  table: StoreChange['table'],
  key: string,
  group: string,
  order: number,
  held: Uint8Array | string = '',
): StoreChange => ({
  table,
  key,
  row: { group, order, bytes: typeof held === 'string' ? toUtf8(held) : held },
});
const textOf = (row: StoreRow | null): string | null => (row === null ? null : fromUtf8(row.bytes));
const keysOf = async (rows: ReturnType<DeviceStore['list']>): Promise<string[]> =>
  (await rows).map(({ key }) => key);

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

/** SQLite in a file, with a word for whoever wants it to fail. */
function sqliteFile() {
  const folder = mkdtempSync(join(tmpdir(), 'store-'));
  folders.push(folder);
  const said: string[] = [];
  const control = {
    failsAt: null as RegExp | null,
    message: 'SQLITE_FULL: database or disk is full',
  };
  const connect = (): SqliteConnection => {
    const database = new DatabaseSync(join(folder, 'chats.db'));
    const does = <T>(sql: string, work: () => T): Promise<T> => {
      said.push(sql);
      return control.failsAt?.test(sql) === true
        ? Promise.reject(new Error(`${control.message} ${sql}`))
        : new Promise((resolve) => {
            resolve(work());
          });
    };
    return {
      exec: (sql) =>
        does(sql, () => {
          database.exec(sql);
        }),
      run: (sql, values) =>
        does(sql, () => {
          database.prepare(sql).run(...values);
        }),
      all: (sql, values) => does(sql, () => database.prepare(sql).all(...values)),
      close: (andDelete) =>
        does(`close ${String(andDelete)}`, () => {
          database.close();
        }),
    };
  };
  return { connect, said, control };
}

// Its own types are those of a browser, which are not known here.
const { IDBFactory, IDBKeyRange } = fakeIndexedDb as unknown as {
  IDBFactory: new () => IdbHost['factory'];
  IDBKeyRange: IdbHost['range'];
};
const browser = (): IdbHost => ({
  factory: new IDBFactory(),
  range: IDBKeyRange,
  crypto,
});

const core = () =>
  fakeCores()({ account: 'ann', deviceClass: 'ios', keep: 'trusted', records: [], log: null });

/** Each way of keeping it, and how it is opened again. */
const KINDS: Record<string, () => () => Promise<DeviceStore>> = {
  'in SQLite, sealed by the core': () => {
    const { connect } = sqliteFile();
    return async () => sealedStore(await sqliteStore(connect()), coreSealer(await core()));
  },
  'in memory': () => () => Promise.resolve(memoryStore()),
  'in SQLite': () => {
    const { connect } = sqliteFile();
    return () => sqliteStore(connect());
  },
  'in IndexedDB': () => {
    const host = browser();
    return () => indexedDbStore(host, 'chats of ann');
  },
};

for (const [kind, make] of Object.entries(KINDS)) {
  describe(`a store ${kind}`, () => {
    it('gives back what it was given, and nothing that was changed outside', async () => {
      const store = await make()();
      const held = bytes(1, 2, 255);
      await store.write([put('core', 'chat/1/group', 'chat/1', 0, held)]);
      held[0] = 9;
      const row = await store.get('core', 'chat/1/group');
      expect(row).toEqual({
        key: 'chat/1/group',
        group: 'chat/1',
        order: 0,
        bytes: bytes(1, 2, 255),
      });
      // Each table has names of its own.
      expect(await store.get('texts', 'chat/1/group')).toBeNull();
    });

    it('lists a group by its order, from both ends and in parts', async () => {
      const store = await make()();
      await store.write([
        put('texts', 'c', 'x', 3),
        put('texts', 'a', 'x', 1.5),
        put('texts', 'b2', 'x', 2),
        put('texts', 'b1', 'x', 2),
        put('texts', 'd', 'x', 1e15),
        put('texts', 'other', 'x1', 2),
        put('texts', 'none', 'w', 2),
        put('chats', 'e', 'x', 2),
      ]);
      const list = (part?: Parameters<DeviceStore['list']>[2]) =>
        keysOf(store.list('texts', 'x', part));
      expect(await list()).toEqual(['a', 'b1', 'b2', 'c', 'd']);
      expect(await list({ isNewestFirst: true })).toEqual(['d', 'c', 'b2', 'b1', 'a']);
      expect(await list({ after: 2 })).toEqual(['c', 'd']);
      expect(await list({ before: 2 })).toEqual(['a']);
      expect(await list({ after: 1.5, before: 1e15, limit: 2 })).toEqual(['b1', 'b2']);
      expect(await list({ before: 3, isNewestFirst: true, limit: 2 })).toEqual(['b2', 'b1']);
      expect(await list({ after: 3, before: 3 })).toEqual([]);
      expect(await list({ limit: 0 })).toEqual([]);
    });

    it('moves a row that is written again, and takes one away', async () => {
      const store = await make()();
      await store.write([put('texts', 'a', 'x', 1), put('texts', 'b', 'x', 2)]);
      await store.write([
        put('texts', 'a', 'y', 3, bytes(7)),
        { table: 'texts', key: 'b', row: null },
        { table: 'texts', key: 'never there', row: null },
      ]);
      expect(await keysOf(store.list('texts', 'x'))).toEqual([]);
      expect(await store.list('texts', 'y')).toEqual([
        { key: 'a', group: 'y', order: 3, bytes: bytes(7) },
      ]);
    });

    it('stores all of a transaction or nothing', async () => {
      const store = await make()();
      await store.write([put('texts', 'a', 'x', 1, 'before')]);
      const change = store.write([
        put('texts', 'a', 'x', 1, 'after'),
        put('core', 'device', '', 0),
        // Bytes that cannot be kept.
        put('core', 'recovery', '', 2, (() => undefined) as unknown as Uint8Array),
      ]);
      await expect(change).rejects.toThrow();
      expect(textOf(await store.get('texts', 'a'))).toBe('before');
      expect(await store.get('core', 'device')).toBeNull();
      await store.write([put('texts', 'c', 'x', 3)]);
      expect(await keysOf(store.list('texts', 'x'))).toEqual(['a', 'c']);
    });

    it('is not there any more once it is erased or closed', async () => {
      const open = make();
      const store = await open();
      await store.write([put('texts', 'a', 'x', 1)]);
      await store.close();
      await expect(store.get('texts', 'a')).rejects.toThrow(new StoreError('closed'));
      const again = await open();
      expect(await keysOf(again.list('texts', 'x'))).toEqual(again.lasts ? ['a'] : []);
      await again.erase();
      await expect(again.write([put('texts', 'b', 'x', 1)])).rejects.toThrow('closed');
      await again.close();
      expect(await keysOf((await open()).list('texts', 'x'))).toEqual([]);
    });
  });
}

describe('SQLite', () => {
  it('holds no text that was not sealed, and names of rows alone', async () => {
    const { connect } = sqliteFile();
    const asked: string[] = [];
    const sealer: Sealer = {
      seal: (rows) => {
        asked.push(rows.map(({ name }) => name).join(' '));
        return Promise.resolve(rows.map(({ bytes: open }) => open.map((byte) => byte ^ 85)));
      },
      open: (rows) => Promise.resolve(rows.map(({ bytes: open }) => open.map((byte) => byte ^ 85))),
    };
    const raw = await sqliteStore(connect());
    expect(raw.isSealed).toBe(false);
    const store = sealedStore(raw, sealer);
    await store.write([
      put('texts', 'a', 'x', 1, 'a secret'),
      put('core', 'device', '', 0, 'sealed before'),
      { table: 'texts', key: 'b', row: null },
      put('notes', 'c', '', 0, 'another'),
    ]);
    // One call for all of them. The core's own record is not sealed a second time.
    expect(asked).toEqual(['["texts","a","x",1] ["notes","c","",0]']);
    expect(textOf(await raw.get('texts', 'a'))).not.toContain('secret');
    expect(textOf(await raw.get('core', 'device'))).toBe('sealed before');
    expect(textOf(await store.get('texts', 'a'))).toBe('a secret');
    expect(textOf(await store.get('notes', 'c'))).toBe('another');
  });

  it('has every write on the disk, and what is deleted overwritten', async () => {
    const { connect } = sqliteFile();
    const connection = connect();
    await sqliteStore(connection);
    const setting = async (name: string) =>
      Object.values((await connection.all(`pragma ${name}`, []))[0] ?? {})[0];
    expect([
      await setting('synchronous'),
      await setting('journal_mode'),
      await setting('secure_delete'),
    ]).toEqual([2, 'wal', 1]);
  });

  it('says that the disk is full, in no other words', async () => {
    const { connect, control } = sqliteFile();
    const store = await sqliteStore(connect());
    await store.write([put('texts', 'a', 'x', 1, 'before')]);
    control.failsAt = /^commit/;
    const change = put('texts', 'a', 'x', 1, 'a secret');
    await expect(store.write([change])).rejects.toEqual(new StoreError('full'));
    control.message = 'near "a secret": syntax error';
    const failure = await store.write([change]).catch((error: unknown) => error);
    expect(String(failure)).toBe('StoreError: failed');
    control.failsAt = null;
    expect(textOf(await store.get('texts', 'a'))).toBe('before');
  });

  it('answers a read after the write before it, and never in the middle of one', async () => {
    const { connect } = sqliteFile();
    const store = await sqliteStore(connect());
    const written = store.write([put('texts', 'a', 'x', 1), put('texts', 'b', 'x', 2)]);
    const read = keysOf(store.list('texts', 'x'));
    await written;
    expect(await read).toEqual(['a', 'b']);
  });

  it('empties its journal and has its files deleted when it is erased', async () => {
    const { connect, said } = sqliteFile();
    const store = await sqliteStore(connect());
    await store.erase();
    expect(said.slice(-2)).toEqual(['pragma wal_checkpoint(truncate)', 'close true']);
  });

  it('leaves a store of a newer version alone', async () => {
    const { connect } = sqliteFile();
    await sqliteStore(connect());
    await connect().exec('pragma user_version = 99');
    await expect(sqliteStore(connect())).rejects.toEqual(new StoreError('too_new'));
  });
  it('leaves one from before the first version alone as well', async () => {
    const { connect } = sqliteFile();
    await sqliteStore(connect());
    await connect().exec('pragma user_version = 1');
    await expect(sqliteStore(connect())).rejects.toEqual(new StoreError('too_old'));
  });
});

describe('IndexedDB', () => {
  /** What lies in the browser, for whoever reads its files. */
  const raw = async (host: IdbHost, table: string, change?: (row: never) => unknown) => {
    const database = await new Promise<IdbDatabase>((resolve) => {
      const request = host.factory.open('chats', STORE_VERSION);
      request.onsuccess = () => {
        resolve(request.result);
      };
    });
    const store = database.transaction([table], 'readwrite').objectStore(table);
    const name = table === 'keys' ? 'rows' : 'a';
    return new Promise<unknown>((resolve) => {
      const request = store.get(name);
      request.onsuccess = () => {
        if (change !== undefined) store.put(change(request.result as never));
        database.close();
        resolve(request.result);
      };
    });
  };

  it('keeps nothing readable, under a key that cannot be taken out', async () => {
    const host = browser();
    const store = await indexedDbStore(host, 'chats');
    const rows = async () => (await raw(host, 'texts')) as { bytes: Uint8Array };
    await store.write([put('texts', 'a', 'x', 1, 'a secret')]);
    const first = await rows();
    expect(Object.keys(first).sort()).toEqual(['bytes', 'group', 'key', 'order']);
    expect(Buffer.from(first.bytes).includes('secret')).toBe(false);
    // The same words again: another random value, and other bytes.
    await store.write([put('texts', 'a', 'x', 1, 'a secret')]);
    const second = await rows();
    expect(Buffer.from(second.bytes.slice(0, 12)).equals(first.bytes.slice(0, 12))).toBe(false);
    expect(Buffer.from(second.bytes.slice(12)).equals(first.bytes.slice(12))).toBe(false);
    const { held } = (await raw(host, 'keys')) as { held: CryptoKey };
    expect(held.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', held)).rejects.toThrow();
  });

  it('notices a row that was changed, moved or renamed from outside', async () => {
    const host = browser();
    const store = await indexedDbStore(host, 'chats');
    const changes: ((row: { bytes: Uint8Array; order: number }) => unknown)[] = [
      (row) => ({ ...row, order: 2 }),
      (row) => ({ ...row, group: 'y' }),
      (row) => {
        const bytes = row.bytes.slice();
        bytes[20] = (bytes[20] ?? 0) ^ 1;
        return { ...row, bytes };
      },
    ];
    for (const change of changes) {
      await store.write([put('texts', 'a', 'x', 1, 'words')]);
      expect(textOf(await store.get('texts', 'a'))).toBe('words');
      await raw(host, 'texts', change);
      await expect(store.get('texts', 'a')).rejects.toEqual(new StoreError('damaged'));
    }
  });

  it('asks the browser to have a write on the disk before it answers', async () => {
    const host = browser();
    const asked: unknown[] = [];
    const open = host.factory.open.bind(host.factory);
    host.factory.open = (name, version) => {
      const request = open(name, version);
      const kept = request as unknown as { addEventListener: (n: string, f: () => void) => void };
      kept.addEventListener('success', () => {
        const database = request.result;
        const transaction = database.transaction.bind(database);
        database.transaction = (names, mode, options) => {
          asked.push([mode, options]);
          return transaction(names, mode, options);
        };
      });
      return request;
    };
    const store = await indexedDbStore(host, 'chats');
    asked.length = 0;
    await store.write([put('texts', 'a', 'x', 1)]);
    await store.get('texts', 'a');
    expect(asked).toEqual([
      ['readwrite', { durability: 'strict' }],
      ['readonly', undefined],
    ]);
  });

  it('lets go when another page deletes it, and says so', async () => {
    const host = browser();
    const [one, two] = [await indexedDbStore(host, 'chats'), await indexedDbStore(host, 'chats')];
    await one.write([put('texts', 'a', 'x', 1)]);
    await two.erase();
    await expect(one.get('texts', 'a')).rejects.toEqual(new StoreError('closed'));
    expect(await keysOf((await indexedDbStore(host, 'chats')).list('texts', 'x'))).toEqual([]);
  });

  it('leaves a store of a newer version alone, and keeps accounts apart', async () => {
    const host = browser();
    const store = await indexedDbStore(host, 'chats of ann');
    await store.write([put('texts', 'a', 'x', 1)]);
    expect(await keysOf((await indexedDbStore(host, 'chats of ben')).list('texts', 'x'))).toEqual(
      [],
    );
    await new Promise((resolve) => {
      const request = host.factory.open('later', 99);
      request.onsuccess = resolve;
    });
    await expect(indexedDbStore(host, 'later')).rejects.toEqual(new StoreError('too_new'));
    await new Promise((resolve) => {
      const request = host.factory.open('earlier', 1);
      request.onsuccess = () => {
        request.result.close();
        resolve(null);
      };
    });
    await expect(indexedDbStore(host, 'earlier')).rejects.toEqual(new StoreError('too_old'));
  });
});
