import { STORE_VERSION, StoreError, TABLES } from './store.ts';
import type { DeviceStore, StoreErrorCode, StoreRow } from './store.ts';
import { sealedStore } from './store-sealed.ts';
import { makeWebKey, webSealer } from './web-sealer.ts';
import type { WebCrypto, WebKey } from './web-sealer.ts';

// The part of a browser's IndexedDB that is used here. A browser's own `indexedDB` and `IDBKeyRange`
// fit; naming them this way asks nobody who reads these types for those of a browser.

type Settled = { onsuccess: unknown; onerror: unknown };
export interface IdbRequest<T> extends Settled {
  readonly result: T;
  readonly error: { readonly name: string } | null;
}
export interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  readonly transaction: { abort(): void } | null;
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
  /** The browser's own `crypto`. */
  crypto: WebCrypto;
}

const BY_PLACE = 'by_place';
const KEYS = 'keys';
const THE_KEY = 'rows';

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

export function settled<T>(request: IdbRequest<T>): Promise<T> {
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
  const { key, group, order, bytes } = value as StoreRow;
  return { key, group, order, bytes };
}

/**
 * For a browser the person trusts. `name` holds the account, so that two of them never meet. The key of
 * the rows is made here, stays in the browser and cannot be read by any script, though a script of this
 * very site can use it.
 */
export async function indexedDbStore(host: IdbHost, name: string): Promise<DeviceStore> {
  const { rows, keyOf } = await openRows(host, name);
  return sealedStore(rows, webSealer(host.crypto, await keyOf()));
}

/** The rows as they lie there, and the key that was made beside them. */
export async function openRows(
  host: IdbHost,
  name: string,
): Promise<{ rows: DeviceStore; keyOf: () => Promise<WebKey> }> {
  const opening = host.factory.open(name, STORE_VERSION);
  let isOld = false;
  opening.onupgradeneeded = ({ oldVersion }: { oldVersion: number }) => {
    if (oldVersion !== 0) {
      isOld = true;
      opening.transaction?.abort();
      return;
    }
    for (const table of TABLES) {
      opening.result
        .createObjectStore(table, { keyPath: 'key' })
        .createIndex(BY_PLACE, ['group', 'order', 'key']);
    }
    opening.result.createObjectStore(KEYS, { keyPath: 'key' });
  };
  const database = await settled(opening).catch((error: unknown) => {
    throw isOld ? new StoreError('too_old') : error;
  });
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

  const keyOf = async (): Promise<WebKey> => {
    const found = await settled(transaction([KEYS], 'readonly').objectStore(KEYS).get(THE_KEY));
    if (found !== undefined) return (found as { held: WebKey }).held;
    const held = await makeWebKey(host.crypto);
    await settled(transaction([KEYS], 'readwrite').objectStore(KEYS).put({ key: THE_KEY, held }));
    return held;
  };

  const rows: DeviceStore = {
    lasts: true,
    isSealed: false,
    async get(table, key) {
      const found = await settled(transaction([table], 'readonly').objectStore(table).get(key));
      return found === undefined ? null : rowOf(found);
    },
    async list(table, group, { after, before, limit = Infinity, isNewestFirst = false } = {}) {
      const found: StoreRow[] = [];
      // A browser refuses a range without room.
      if (limit <= 0 || (after !== undefined && before !== undefined && after >= before)) {
        return [];
      }
      // An array stands above every number and every text in the order of keys.
      const low = after === undefined ? [group] : [group, after, []];
      const high = before === undefined ? [group, []] : [group, before];
      const range = host.range.bound(low, high, true, true);
      const request = transaction([table], 'readonly')
        .objectStore(table)
        .index(BY_PLACE)
        .openCursor(range, isNewestFirst ? 'prev' : 'next');
      await new Promise<void>((resolve, reject) => {
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor !== null) found.push(rowOf(cursor.value));
          if (cursor === null || found.length >= limit) resolve();
          else cursor.continue();
        };
        request.onerror = () => {
          reject(new StoreError(codeOf(request.error)));
        };
      });
      return found;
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
  return { rows, keyOf };
}
