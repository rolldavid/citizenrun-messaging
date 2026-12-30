import { STORE_VERSION, StoreError, TABLES } from './store.ts';
import type { DeviceStore, StoreErrorCode, StoreRow } from './store.ts';

// The part of a browser's IndexedDB that is used here. A browser's own `indexedDB` and `IDBKeyRange`
// fit; naming them this way asks nobody who reads these types for those of a browser.

type Settled = { onsuccess: unknown; onerror: unknown };
export interface IdbRequest<T> extends Settled {
  readonly result: T;
  readonly error: { readonly name: string } | null;
}
export interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  onupgradeneeded: unknown;
}
export interface IdbObjectStore {
  get(key: string): IdbRequest<unknown>;
  put(value: unknown): IdbRequest<unknown>;
  delete(key: string): IdbRequest<unknown>;
  createIndex(name: string, keyPath: string[]): unknown;
  index(name: string): {
    openCursor(range: unknown, direction: 'next' | 'prev'): IdbRequest<IdbCursor | null>;
  };
}
export interface IdbCursor {
  readonly value: unknown;
  continue(): void;
}
export interface IdbTransaction {
  readonly error: { readonly name: string } | null;
  oncomplete: unknown;
  onabort: unknown;
  objectStore(name: string): IdbObjectStore;
  abort(): void;
}
export interface IdbDatabase {
  onversionchange: unknown;
  onclose: unknown;
  createObjectStore(name: string, options: { keyPath: string }): IdbObjectStore;
  transaction(
    names: string[],
    mode: 'readonly' | 'readwrite',
    options?: { durability: 'strict' },
  ): IdbTransaction;
  close(): void;
}
export interface IdbHost {
  factory: {
    open(name: string, version: number): IdbOpenRequest;
    deleteDatabase(name: string): IdbRequest<unknown>;
  };
  /** `IDBKeyRange`. */
  range: { bound(low: unknown, high: unknown, lowOpen: boolean, highOpen: boolean): unknown };
}

const BY_PLACE = 'by_place';

function codeOf(error: { readonly name: string } | null): StoreErrorCode {
  switch (error?.name ?? '') {
    case 'QuotaExceededError':
      return 'full';
    case 'VersionError':
      return 'too_new';
    case 'InvalidStateError':
      return 'closed';
    default:
      return 'failed';
  }
}

function settled<T>(request: IdbRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new StoreError(codeOf(request.error)));
    };
  });
}

function rowOf(value: unknown): StoreRow {
  const { key, group, order, value: held, bytes } = value as StoreRow;
  return { key, group, order, value: held, bytes };
}

/** For a browser the person trusts. `name` holds the account, so that two of them never meet. */
export async function indexedDbStore(host: IdbHost, name: string): Promise<DeviceStore> {
  const opening = host.factory.open(name, STORE_VERSION);
  opening.onupgradeneeded = () => {
    for (const table of TABLES) {
      opening.result
        .createObjectStore(table, { keyPath: 'key' })
        .createIndex(BY_PLACE, ['group', 'order', 'key']);
    }
  };
  const database = await settled(opening);
  let isClosed = false;
  const close = (): void => {
    isClosed = true;
    database.close();
  };
  // Another page deletes it or brings a newer layout: this one lets go of it, and says so from now on.
  database.onversionchange = close;
  // The browser took it away, as when its data is cleared.
  database.onclose = close;

  const transaction = (names: string[], mode: 'readonly' | 'readwrite'): IdbTransaction => {
    if (isClosed) throw new StoreError('closed');
    try {
      return mode === 'readonly'
        ? database.transaction(names, mode)
        : // Without it a browser answers before anything is on the disk.
          database.transaction(names, mode, { durability: 'strict' });
    } catch (error) {
      throw new StoreError(codeOf(error instanceof Error ? error : null));
    }
  };

  return {
    lasts: true,
    async get(table, key) {
      const found = await settled(transaction([table], 'readonly').objectStore(table).get(key));
      return found === undefined ? null : rowOf(found);
    },
    async list(table, group, { after, before, limit = Infinity, isNewestFirst = false } = {}) {
      const rows: StoreRow[] = [];
      // A browser refuses a range without room.
      if (limit <= 0 || (after !== undefined && before !== undefined && after >= before)) {
        return rows;
      }
      // An array stands above every number and every text in the order of keys.
      const low = after === undefined ? [group] : [group, after, []];
      const high = before === undefined ? [group, []] : [group, before];
      const range = host.range.bound(low, high, true, true);
      const request = transaction([table], 'readonly')
        .objectStore(table)
        .index(BY_PLACE)
        .openCursor(range, isNewestFirst ? 'prev' : 'next');
      return new Promise((resolve, reject) => {
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor !== null) rows.push(rowOf(cursor.value));
          if (cursor === null || rows.length >= limit) resolve(rows);
          else cursor.continue();
        };
        request.onerror = () => {
          reject(new StoreError(codeOf(request.error)));
        };
      });
    },
    async write(changes) {
      if (changes.length === 0) return;
      const open = transaction([...new Set(changes.map(({ table }) => table))], 'readwrite');
      const done = new Promise<void>((resolve, reject) => {
        open.oncomplete = () => {
          resolve();
        };
        open.onabort = () => {
          reject(new StoreError(codeOf(open.error)));
        };
      });
      try {
        for (const { table, key, row } of changes) {
          const store = open.objectStore(table);
          if (row === null) store.delete(key);
          else store.put({ key, ...row });
        }
      } catch {
        // One of them cannot be stored: none of them is.
        open.abort();
      }
      await done;
    },
    async erase() {
      if (isClosed) throw new StoreError('closed');
      close();
      await settled(host.factory.deleteDatabase(name));
    },
    close() {
      close();
      return Promise.resolve();
    },
  };
}
