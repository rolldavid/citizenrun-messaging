import { STORE_VERSION, StoreError, TABLES } from './store.ts';
import type { DeviceStore, StoreChange, StoreErrorCode, StoreRow } from './store.ts';
import { sealedStore } from './store-sealed.ts';
import type { PasskeyKey, SecondKey, StorePart } from './store-part.ts';
import { ProtectedError } from '../types.ts';
import type { StoreKey, Uuid } from '../types.ts';
import { makeWebKey, openWebKey, readWebKey, webSealer } from './web-sealer.ts';
import type { WebCrypto, WebKey } from './web-sealer.ts';

// The part of a browser's IndexedDB that is used here. A browser's own `indexedDB` and `IDBKeyRange`
// fit; naming them this way asks nobody who reads these types for those of a browser.

type Settled = { onsuccess: unknown; onerror: unknown };
export interface IdbRequest<T> extends Settled {
  readonly result: T;
  readonly error: { readonly name: string } | null;
}
export interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  readonly transaction: Upgrade | null;
  onupgradeneeded: unknown;
}
export interface IdbObjectStore {
  get(key: string): IdbRequest<unknown>;
  getAll(): IdbRequest<unknown[]>;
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
  readonly version: number;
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
/** The second key, sealed with the server's part, and the number under which the server knows it. */
const SECOND = 'second';
/** The second key, sealed for each passkey of the person's list. */
const PASSKEYS = 'passkeys';
/** That number, before the rows have moved, and whether the server had set the store aside when it last said so. */
const NEXT = 'next';
const KEY_BYTES = 32;
/** The same rows, sealed once more. An application of before leaves them alone. */
const MOVED_VERSION = STORE_VERSION + 1;

const isSame = (one: Uint8Array, two: Uint8Array): boolean =>
  one.length === two.length && one.every((byte, at) => byte === two[at]);

/** Both are in the order of their keys. */
const isUntouched = (now: readonly StoreRow[], then: readonly StoreRow[]): boolean =>
  now.length === then.length &&
  now.every((row, at) => {
    const other = then[at];
    return other !== undefined && row.key === other.key && isSame(row.bytes, other.bytes);
  });

type Upgrade = { abort(): void; objectStore(name: string): IdbObjectStore };
type Second = { key: typeof SECOND; store: string; version: number; sealed: Uint8Array };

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
 *
 * With `second` all rows are sealed once more, those of the core too, under a key that opens only with the
 * server's part: whoever has the browser and no session of the account opens nothing. The first key stays
 * as it was, so nothing the server does or gives makes them easier to open than without it.
 *
 * A passkey in place of the server's part opens what has moved, and changes nothing.
 */
export async function indexedDbStore(
  host: IdbHost,
  name: string,
  second?: SecondKey | PasskeyKey,
): Promise<DeviceStore> {
  const { crypto } = host;
  let database = await connect(host, name);
  let asking = second;
  try {
    if (database.version === STORE_VERSION && second !== undefined && 'ask' in second) {
      const moved = await move(host, name, database, second);
      database = moved?.database ?? (await connect(host, name));
      // It has just come twice.
      if (moved !== null) asking = { ask: () => Promise.resolve(moved.given) };
    }
    const { rows, keyOf, putKey } = openedRows(host, name, database);
    const held = await secondOf(database);
    if (held === null) {
      // No passkey has a part in it yet, and the server may have set it aside.
      const isByPasskey = second !== undefined && 'open' in second;
      const next = await nextOf(database);
      if (next !== null && (isByPasskey || next.isShut === true)) {
        throw new StoreError('part_missing');
      }
      return sealedStore(rows, webSealer(crypto, await keyOf()));
    }
    const opened = await secondKey(host, name, held, asking);
    const outer = sealedStore(rows, webSealer(crypto, opened.key), true);
    const store = sealedStore(outer, webSealer(crypto, await keyOf()));
    const { bytesOf } = opened;
    if (bytesOf === null) return store;
    return {
      ...store,
      async forPasskeys(passkeys, seal) {
        const wanted = [...new Set(passkeys)].toSorted();
        const there = held.passkeys.map(({ device }) => device).toSorted();
        if (wanted.join() === there.join()) return;
        const bytes = await bytesOf();
        let sealed: readonly StoreKey[];
        try {
          sealed = wanted.length === 0 ? [] : await seal(partName(name, held), bytes);
        } finally {
          bytes.fill(0);
        }
        const kept = sealed.filter(({ device }) => wanted.includes(device));
        await putKey({ key: PASSKEYS, sealed: kept });
        held.passkeys = kept;
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * The number of a store whose rows have moved: with it the page asks for the server's part early. And the
 * passkeys that open it without that part.
 */
export async function storeNumber(
  host: Pick<IdbHost, 'factory'>,
  name: string,
): Promise<{ store: string; version: number; passkeys: readonly Uuid[] } | null> {
  let database: IdbDatabase;
  try {
    // A newer number on a store of before would make every page that has it open let go of it.
    (await openAt(host, name, STORE_VERSION, 'found')).close();
    return null;
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== 'too_new') return null;
  }
  try {
    database = await openAt(host, name, MOVED_VERSION, 'found');
  } catch {
    return null;
  }
  try {
    const held = await secondOf(database);
    if (held === null) return null;
    const { store, version, passkeys } = held;
    return { store, version, passkeys: passkeys.map(({ device }) => device) };
  } finally {
    database.close();
  }
}

async function secondOf(
  database: IdbDatabase,
): Promise<(Second & { passkeys: readonly StoreKey[] }) | null> {
  if (database.version === STORE_VERSION) return null;
  const store = database.transaction([KEYS], 'readonly').objectStore(KEYS);
  const held = (await settled(store.get(SECOND))) as Second | undefined;
  if (held === undefined) throw new StoreError('damaged');
  const also = (await settled(store.get(PASSKEYS))) as { sealed: readonly StoreKey[] } | undefined;
  return { ...held, passkeys: also?.sealed ?? [] };
}

/** What the second key is sealed as: never that of another store or of another version. */
const partName = (name: string, { store, version }: { store: string; version: number }): string =>
  JSON.stringify(['part', name, store, version]);

const REFUSED = { aside: 'part_aside', over: 'part_over', none: 'part_missing' } as const;
const refused = (given: Exclude<StorePart, { state: 'open' }>): StoreError =>
  new StoreError(REFUSED[given.state], given.state === 'aside' && given.canBeLetIn === true);

async function secondKey(
  host: IdbHost,
  name: string,
  held: Second & { passkeys: readonly StoreKey[] },
  second: SecondKey | PasskeyKey | undefined,
): Promise<{ key: WebKey; bytesOf: (() => Promise<Uint8Array>) | null }> {
  const { crypto } = host;
  const { store, version, sealed } = held;
  const named = partName(name, held);
  if (second !== undefined && 'open' in second) {
    if (held.passkeys.length === 0) throw new StoreError('part_missing');
    for (const one of held.passkeys) {
      let bytes: Uint8Array;
      try {
        bytes = await second.open(named, one.sealed);
      } catch (error) {
        // It is sealed for another passkey. Anything else says nothing about the store.
        if (error instanceof ProtectedError && error.code === 'archive_damaged') continue;
        throw error;
      }
      const key = await readWebKey(crypto, bytes);
      bytes.fill(0);
      return { key, bytesOf: null };
    }
    throw new StoreError('part_wrong');
  }
  let given: StorePart | undefined;
  try {
    given = await second?.ask({ store, version, isFirst: false });
  } catch {
    // No answer says nothing about the rows.
  }
  if (given === undefined) throw new StoreError('part_missing');
  if (given.state !== 'open') throw refused(given);
  try {
    const by = await readWebKey(crypto, given.part, ['unwrapKey', 'decrypt']);
    const bytesOf = async () => {
      const [bytes] = await webSealer(crypto, by).open([{ name: named, bytes: sealed }]);
      return bytes ?? new Uint8Array();
    };
    return { key: await openWebKey(crypto, { by, name: named, sealed }), bytesOf };
  } catch {
    throw new StoreError('part_wrong');
  }
}

/**
 * Seals the rows of before once more, in the one write that also brings the new number of the layout. Only
 * after the server has given the same part twice, one request after the other. Null: they stay as they
 * are, and the next start tries again. One that was set aside stays closed as if its rows had moved, and
 * keeps its number for the yes that opens it.
 */
async function move(
  host: IdbHost,
  name: string,
  database: IdbDatabase,
  second: SecondKey,
): Promise<{ database: IdbDatabase; given: StorePart } | null> {
  const { crypto } = host;
  try {
    const { rows, keyOf } = openedRows(host, name, database);
    await keyOf();
    const store = await nextNumber(host, database);
    const [first, again] = [
      await second.ask({ store, version: null, isFirst: true }),
      await second.ask({ store, version: null, isFirst: true }),
    ];
    for (const one of [first, again]) {
      if (one.state !== 'aside' && one.state !== 'over') continue;
      // Else whoever keeps the next answer away would open it. Where the browser refuses that, it is closed today.
      await keepNext(database, { store, isShut: true }).catch(() => undefined);
      throw refused(one);
    }
    if (first.state !== 'open' || again.state !== 'open') return null;
    const { version, part } = first;
    if (part.length !== KEY_BYTES || again.version !== version || !isSame(part, again.part)) {
      return null;
    }
    // It may be opened again, whether it moves now or not.
    if ((await nextOf(database))?.isShut === true) await keepNext(database, { store });

    const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES)) as Uint8Array;
    const [sealed] = await webSealer(crypto, await readWebKey(crypto, part)).seal([
      { name: partName(name, { store, version }), bytes },
    ]);
    if (sealed === undefined) return null;
    const moved: StoreChange[] = [];
    const read = new Map<string, readonly StoreRow[]>();
    const taken = {
      ...rows,
      write: (all: readonly StoreChange[]) => {
        moved.push(...all);
        return Promise.resolve();
      },
    };
    const outer = sealedStore(taken, webSealer(crypto, await readWebKey(crypto, bytes)), true);
    bytes.fill(0);
    for (const table of TABLES) {
      const all = (
        await settled(database.transaction([table], 'readonly').objectStore(table).getAll())
      ).map(rowOf);
      read.set(table, all);
      await outer.write(all.map(({ key, ...row }) => ({ table, key, row })));
    }
    database.close();
    const lay = (transaction: Upgrade): void => {
      for (const { table, key, row } of moved) transaction.objectStore(table).put({ key, ...row });
      const keys = transaction.objectStore(KEYS);
      keys.put({ key: SECOND, store, version, sealed } satisfies Second);
      keys.delete(NEXT);
    };
    const whole = await openAt(host, name, MOVED_VERSION, (transaction) => {
      let left = TABLES.length;
      for (const table of TABLES) {
        const there = transaction.objectStore(table).getAll();
        there.onsuccess = () => {
          try {
            // Another page wrote after they were read here: what it wrote is not given up for this.
            if (!isUntouched(there.result.map(rowOf), read.get(table) ?? [])) transaction.abort();
            else if ((left -= 1) === 0) lay(transaction);
          } catch {
            transaction.abort();
          }
        };
      }
    });
    return { database: whole, given: first };
  } catch (error) {
    if (error instanceof StoreError && ['part_aside', 'part_over'].includes(error.code))
      throw error;
    return null;
  } finally {
    database.close();
  }
}

/** The number of a store that has not moved, once the server was asked about it. */
type Next = { store: string; isShut?: true };
async function nextOf(database: IdbDatabase): Promise<Next | null> {
  const keys = database.transaction([KEYS], 'readonly').objectStore(KEYS);
  return ((await settled(keys.get(NEXT))) as Next | undefined) ?? null;
}
async function keepNext(database: IdbDatabase, next: Next): Promise<void> {
  const keys = database.transaction([KEYS], 'readwrite').objectStore(KEYS);
  await settled(keys.put({ key: NEXT, ...next }));
}
/** Kept before the server hears it, so that a move cut short goes on with the same one. */
async function nextNumber(host: IdbHost, database: IdbDatabase): Promise<string> {
  const found = await nextOf(database);
  if (found !== null) return found.store;
  const store = host.crypto.randomUUID();
  await keepNext(database, { store });
  return store;
}

/** Opens one layout and no other: one that is there, or a new one, or the one before after `fill`. */
async function openAt(
  host: Pick<IdbHost, 'factory'>,
  name: string,
  version: number,
  how: 'found' | 'made' | ((transaction: Upgrade) => void),
): Promise<IdbDatabase> {
  const opening = host.factory.open(name, version);
  let isOld = false;
  opening.onupgradeneeded = ({ oldVersion }: { oldVersion: number }) => {
    const { transaction } = opening;
    if (how === 'made' && oldVersion === 0) {
      for (const table of TABLES) {
        opening.result
          .createObjectStore(table, { keyPath: 'key' })
          .createIndex(BY_PLACE, ['group', 'order', 'key']);
      }
      opening.result.createObjectStore(KEYS, { keyPath: 'key' });
    } else if (typeof how === 'function' && transaction !== null && oldVersion === STORE_VERSION) {
      try {
        how(transaction);
      } catch {
        transaction.abort();
      }
    } else {
      isOld = true;
      transaction?.abort();
    }
  };
  return settled(opening).catch((error: unknown) => {
    throw isOld ? new StoreError('too_old') : error;
  });
}

/** The store as it lies there, or a new one of the layout without a second key. */
async function connect(host: IdbHost, name: string): Promise<IdbDatabase> {
  try {
    return await openAt(host, name, STORE_VERSION, 'made');
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== 'too_new') throw error;
    return openAt(host, name, MOVED_VERSION, 'found');
  }
}

/** The rows as they lie there, and the key that was made beside them. */
export async function openRows(
  host: IdbHost,
  name: string,
): Promise<{ rows: DeviceStore; keyOf: () => Promise<WebKey> }> {
  return openedRows(host, name, await openAt(host, name, STORE_VERSION, 'made'));
}

function openedRows(
  host: IdbHost,
  name: string,
  database: IdbDatabase,
): {
  rows: DeviceStore;
  keyOf: () => Promise<WebKey>;
  putKey: (row: { key: string; sealed: unknown }) => Promise<void>;
} {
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
  const putKey = async (row: { key: string; sealed: unknown }): Promise<void> => {
    await settled(transaction([KEYS], 'readwrite').objectStore(KEYS).put(row));
  };
  return { rows, keyOf, putKey };
}
