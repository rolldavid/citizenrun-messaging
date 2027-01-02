import * as fakeIndexedDb from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { fromUtf8, toBase64Url, toUtf8 } from './bytes.ts';
import { indexedDbStore, storeNumber } from './store-indexed-db.ts';
import type { IdbDatabase, IdbHost } from './store-indexed-db.ts';
import { askedEarly, askedParts, passkeyStore } from './store-part.ts';
import type { PasskeyKey, SecondKey, StorePart } from './store-part.ts';
import { STORE_VERSION, StoreError } from './store.ts';
import type { DeviceStore, StoreChange } from './store.ts';
import { ProtectedError } from '../types.ts';
import type { StoreKey } from '../types.ts';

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
const NAME = 'chats of ann';
const partOf = (byte: number) => new Uint8Array(32).fill(byte);
type Asked = Parameters<SecondKey['ask']>[0];

/** A server that gives every store its own part, or what the test says. */
function server() {
  const asked: Asked[] = [];
  const parts = new Map<string, Uint8Array>();
  const says: { answer: ((given: Asked, count: number) => StorePart | Error) | null } = {
    answer: null,
  };
  const open = ({ store }: Asked): StorePart => {
    const part = parts.get(store) ?? partOf(parts.size + 1);
    parts.set(store, part);
    return { state: 'open', version: 4, part };
  };
  const second: SecondKey = {
    ask(given) {
      asked.push(given);
      const answer = says.answer?.(given, asked.length) ?? open(given);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
  return { asked, says, open, second };
}

const put = (table: StoreChange['table'], key: string, words: string): StoreChange => ({
  table,
  key,
  row: { group: '', order: 1, bytes: toUtf8(words) },
});
const wordsOf = async (store: DeviceStore, table: StoreChange['table'], key: string) => {
  const row = await store.get(table, key);
  return row === null ? null : fromUtf8(row.bytes);
};
const settledOf = <T>(request: { onsuccess: unknown; onerror: unknown; result: T }) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(new Error('refused'));
    };
  });

/** What lies in the browser, for whoever reads its files. */
async function files(host: IdbHost, change?: (database: IdbDatabase) => Promise<unknown>) {
  const at = (version: number) => settledOf(host.factory.open(NAME, version));
  const database = await at(STORE_VERSION).catch(() => at(STORE_VERSION + 1));
  await change?.(database);
  const all = async (table: string) =>
    settledOf(database.transaction([table], 'readonly').objectStore(table).getAll());
  const held = {
    version: database.version,
    keys: (await all('keys')) as Record<string, unknown>[],
    texts: (await all('texts')) as { key: string; bytes: Uint8Array }[],
    core: (await all('core')) as { key: string; bytes: Uint8Array }[],
  };
  database.close();
  return held;
}

/** A store as every version until now has left it. */
async function before(host: IdbHost) {
  const store = await indexedDbStore(host, NAME);
  await store.write([put('texts', 'a', 'a secret'), put('core', 'device', 'sealed by the core')]);
  await store.close();
}
const never = (): Promise<Uint8Array> => Promise.reject(new Error('never asked'));
const isAllThere = async (store: DeviceStore) => {
  expect(await wordsOf(store, 'texts', 'a')).toBe('a secret');
  expect(await wordsOf(store, 'core', 'device')).toBe('sealed by the core');
};

describe('a store with the server’s part', () => {
  it('seals the rows of before once more, those of the core too, in one write', async () => {
    const host = browser();
    await before(host);
    const old = await files(host);
    const { second, asked } = server();
    const store = await indexedDbStore(host, NAME, second);
    await isAllThere(store);
    // The same part twice, one request after the other, for one number.
    const [first] = asked;
    expect(asked).toEqual([
      { store: first?.store, version: null, isFirst: true },
      { store: first?.store, version: null, isFirst: true },
    ]);
    await store.write([put('texts', 'b', 'another'), put('core', 'chat', 'more of the core')]);
    await store.close();

    const now = await files(host);
    expect(now.version).toBe(STORE_VERSION + 1);
    // No record of the core lies there as the core has sealed it.
    for (const { bytes } of now.core) expect(Buffer.from(bytes).includes('core')).toBe(false);
    const [was, is] = [old.texts[0]?.bytes, now.texts[0]?.bytes];
    expect(is?.length).toBe((was?.length ?? 0) + 28);
    expect(await storeNumber(host, NAME)).toEqual({
      store: first?.store,
      version: 4,
      passkeys: [],
    });

    const again = await indexedDbStore(host, NAME, second);
    await isAllThere(again);
    expect(await wordsOf(again, 'texts', 'b')).toBe('another');
    expect(asked[2]).toEqual({ store: first?.store, version: 4, isFirst: false });
  });

  it('keeps neither the part nor the key in the browser, and gives no script the key', async () => {
    const host = browser();
    const made: Uint8Array[] = [];
    const uses: unknown[] = [];
    const { subtle } = crypto;
    const watched = {
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes),
      randomUUID: () => crypto.randomUUID(),
      subtle: {
        generateKey: subtle.generateKey.bind(subtle),
        encrypt: subtle.encrypt.bind(subtle),
        decrypt: subtle.decrypt.bind(subtle),
        importKey: (...given: Parameters<typeof subtle.importKey>) => {
          const [, bytes, , canBeTakenOut] = given;
          made.push(Uint8Array.from(bytes as unknown as Uint8Array));
          uses.push(canBeTakenOut);
          return subtle.importKey(...given);
        },
        unwrapKey: (...given: Parameters<typeof subtle.unwrapKey>) => {
          uses.push(given[5]);
          return subtle.unwrapKey(...given);
        },
      },
    } as unknown as IdbHost['crypto'];
    const { second } = server();
    const store = await indexedDbStore({ ...host, crypto: watched }, NAME, second);
    await store.write([put('texts', 'a', 'a secret')]);
    await store.close();
    // The part and the second key were there when it was made.
    expect(new Set(made.map(toBase64Url)).size).toBe(2);
    const lying = JSON.stringify((await files(host)).keys, (_, value: unknown) =>
      value instanceof Uint8Array ? toBase64Url(value) : value,
    );
    for (const key of made) expect(lying).not.toContain(toBase64Url(key));
    made.length = 0;
    await (await indexedDbStore({ ...host, crypto: watched }, NAME, second)).close();
    // At every later start the part alone comes by.
    expect(made).toEqual([partOf(1)]);
    expect(uses).not.toContain(true);
  });

  it('is as safe as before when somebody knows the part', async () => {
    const host = browser();
    await before(host);
    const [was] = (await files(host)).texts;
    const { second, says } = server();
    says.answer = () => ({ state: 'open', version: 0, part: partOf(0) });
    await (await indexedDbStore(host, NAME, second)).close();
    const { texts, keys } = await files(host);
    const lying = keys.find(({ key }) => key === 'second') as {
      store: string;
      sealed: Uint8Array;
    };
    const importKey = (bytes: Uint8Array) =>
      crypto.subtle.importKey('raw', Uint8Array.from(bytes), 'AES-GCM', false, ['decrypt']);
    const open = async (by: Uint8Array, name: unknown[], bytes: Uint8Array) =>
      new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: Uint8Array.from(bytes.subarray(0, 12)),
            additionalData: Uint8Array.from(toUtf8(JSON.stringify(name))),
          },
          await importKey(by),
          Uint8Array.from(bytes.subarray(12)),
        ),
      );
    const key = await open(partOf(0), ['part', NAME, lying.store, 0], lying.sealed);
    const inner = await open(key, ['texts', 'a', '', 1], texts[0]?.bytes ?? key);
    // What comes out is what lay there before: sealed with the key that cannot be taken out.
    expect(inner).toEqual(was?.bytes);
  });

  it('moves nothing before the same part came twice, and goes on with the same number', async () => {
    const host = browser();
    await before(host);
    const { second, says, asked, open } = server();
    const no = new Error('no_answer');
    const answers: ((given: Asked, count: number) => StorePart | Error)[] = [
      () => no,
      () => ({ state: 'none' }),
      (given, count) => (count % 2 === 1 ? open(given) : no),
      (_, count) => ({ state: 'open', version: 4, part: partOf(count) }),
      (_, count) => ({ state: 'open', version: count, part: partOf(1) }),
      () => ({ state: 'open', version: 4, part: partOf(1).subarray(1) }),
    ];
    for (const answer of answers) {
      asked.length = 0;
      says.answer = answer;
      const store = await indexedDbStore(host, NAME, second);
      await isAllThere(store);
      await store.close();
      expect((await files(host)).version).toBe(STORE_VERSION);
      expect(await storeNumber(host, NAME)).toBeNull();
    }
    const [{ store: number } = { store: '' }] = asked;
    says.answer = null;
    await isAllThere(await indexedDbStore(host, NAME, second));
    expect(asked.at(-1)?.store).toBe(number);
  });

  it.each(['aside', 'over'] as const)(
    'stays closed before the move too when it was set %s, and changes in its files nothing but the note of it',
    async (state) => {
      const host = browser();
      await before(host);
      const { second, says, asked, open } = server();
      says.answer = (given, count) => (count === 1 ? open(given) : new Error('no_answer'));
      await (await indexedDbStore(host, NAME, second)).close();
      const was = await files(host);
      // At either of the two questions.
      for (const at of [1, 2]) {
        asked.length = 0;
        says.answer = (given, count) => (count === at ? { state } : open(given));
        await expect(indexedDbStore(host, NAME, second)).rejects.toEqual(
          new StoreError(`part_${state}`),
        );
        // A passkey that nobody checks here is no way around it.
        await expect(indexedDbStore(host, NAME, { open: () => never() })).rejects.toEqual(
          new StoreError('part_missing'),
        );
        const isShut = was.keys.map((one) => (one.key === 'next' ? { ...one, isShut: true } : one));
        expect(await files(host)).toEqual({ ...was, keys: isShut });
        // Whoever keeps the server's answer away opens nothing with it, and neither does another answer but a part.
        const silent = [() => new Error('no_answer'), () => ({ state: 'none' }) as const];
        for (const answer of [
          ...silent,
          (given: Asked, n: number) => (n === 1 ? open(given) : new Error()),
        ]) {
          says.answer = answer;
          asked.length = 0;
          const closed = new StoreError('part_missing');
          await expect(indexedDbStore(host, NAME, second)).rejects.toEqual(closed);
          await expect(indexedDbStore(host, NAME)).rejects.toEqual(closed);
        }
        expect(await files(host)).toEqual({ ...was, keys: isShut });
      }
      // After a yes it moves under that number, and everything is there.
      const number = asked[0]?.store;
      says.answer = null;
      await isAllThere(await indexedDbStore(host, NAME, second));
      expect((await storeNumber(host, NAME))?.store).toBe(number);
      expect(new Set(asked.map(({ store }) => store))).toEqual(new Set([number]));
    },
  );

  it('is open as before once the server gives its part again, also when the move fails then', async () => {
    const host = browser();
    await before(host);
    const { second, says } = server();
    says.answer = () => ({ state: 'aside' });
    await expect(indexedDbStore(host, NAME, second)).rejects.toEqual(new StoreError('part_aside'));
    says.answer = null;
    const open = host.factory.open.bind(host.factory);
    const isFull: IdbHost = {
      ...host,
      factory: {
        deleteDatabase: host.factory.deleteDatabase.bind(host.factory),
        open: (name, version) => {
          if (version > STORE_VERSION) throw new Error('no room');
          return open(name, version);
        },
      },
    };
    const store = await indexedDbStore(isFull, NAME, second);
    await isAllThere(store);
    await store.close();
    expect((await files(host)).keys.some((one) => 'isShut' in one)).toBe(false);
  });

  it('has everything when the move is cut short at any point', async () => {
    // Where the browser refuses, counted over all writes.
    for (let cut = 0; cut < 12; cut += 1) {
      const host = browser();
      await before(host);
      const { second } = server();
      let writes = 0;
      const open = host.factory.open.bind(host.factory);
      const cutting: IdbHost = {
        ...host,
        factory: {
          deleteDatabase: host.factory.deleteDatabase.bind(host.factory),
          open(name, version) {
            const request = open(name, version);
            if (version !== STORE_VERSION + 1) return request;
            const kept = request as unknown as {
              addEventListener: (name: string, work: () => void) => void;
            };
            kept.addEventListener('upgradeneeded', () => {
              const transaction = request.transaction;
              if (transaction === null) return;
              const objectStore = transaction.objectStore.bind(transaction);
              transaction.objectStore = (table) => {
                const store = objectStore(table);
                const write = store.put.bind(store);
                store.put = (value) => {
                  writes += 1;
                  if (writes > cut) transaction.abort();
                  return write(value);
                };
                return store;
              };
            });
            return request;
          },
        },
      };
      await isAllThere(await indexedDbStore(cutting, NAME, second));
      const { version } = await files(host);
      expect(version).toBe(writes > cut ? STORE_VERSION : STORE_VERSION + 1);
      await isAllThere(await indexedDbStore(host, NAME, second));
      expect((await files(host)).version).toBe(STORE_VERSION + 1);
    }
  });

  it('does not move over what another page wrote meanwhile', async () => {
    const host = browser();
    await before(host);
    const { second } = server();
    // Without locks another page may have it open: it writes after the rows were read here.
    const { factory } = host;
    let isDue = true;
    const watched: IdbHost = {
      ...host,
      factory: {
        deleteDatabase: (name) => factory.deleteDatabase(name),
        open(name, version) {
          if (version === STORE_VERSION || !isDue) return factory.open(name, version);
          isDue = false;
          const outside = {} as ReturnType<typeof factory.open>;
          const written = files(host, (database) =>
            settledOf(
              database
                .transaction(['texts'], 'readwrite')
                .objectStore('texts')
                .put({ key: 'late', group: '', order: 2, bytes: new Uint8Array(40) }),
            ),
          );
          void written.then(() => {
            const opening = factory.open(name, version);
            const hand = (what: 'onsuccess' | 'onerror' | 'onupgradeneeded') => {
              (opening as unknown as Record<string, unknown>)[what] = (event: unknown) => {
                Object.defineProperties(outside, {
                  result: { get: () => opening.result, configurable: true },
                  error: { get: () => opening.error, configurable: true },
                  transaction: { get: () => opening.transaction, configurable: true },
                });
                (outside[what] as ((event: unknown) => void) | undefined)?.(event);
              };
            };
            for (const what of ['onsuccess', 'onerror', 'onupgradeneeded'] as const) hand(what);
          });
          return outside;
        },
      },
    };
    const store = await indexedDbStore(watched, NAME, second);
    await isAllThere(store);
    await store.close();
    const there = await files(host);
    expect(there.version).toBe(STORE_VERSION);
    expect(there.texts.map(({ key }) => key)).toEqual(['a', 'late']);
  });

  it('stays closed without the part, and loses nothing', async () => {
    const host = browser();
    await before(host);
    const { second, says } = server();
    await (await indexedDbStore(host, NAME, second)).close();
    const lying = await files(host);
    const cases: [StorePart | Error, string][] = [
      [new Error('no_answer'), 'part_missing'],
      [{ state: 'none' }, 'part_missing'],
      [{ state: 'aside' }, 'part_aside'],
      [{ state: 'over' }, 'part_over'],
      [{ state: 'open', version: 4, part: partOf(9) }, 'part_wrong'],
      [{ state: 'open', version: 4, part: new Uint8Array(3) }, 'part_wrong'],
    ];
    for (const [answer, code] of cases) {
      says.answer = () => answer;
      await expect(indexedDbStore(host, NAME, second)).rejects.toEqual(
        new StoreError(code as 'part_missing'),
      );
      expect(await files(host)).toEqual(lying);
    }
    // An application that knows of no part.
    await expect(indexedDbStore(host, NAME)).rejects.toEqual(new StoreError('part_missing'));
    says.answer = null;
    await isAllThere(await indexedDbStore(host, NAME, second));
  });

  it('tells a row that was changed from a wrong part', async () => {
    const host = browser();
    await before(host);
    const { second } = server();
    await (await indexedDbStore(host, NAME, second)).close();
    await files(host, async (database) => {
      const store = database.transaction(['core'], 'readwrite').objectStore('core');
      const row = (await settledOf(store.get('device'))) as { bytes: Uint8Array };
      const bytes = row.bytes.slice();
      bytes[20] = (bytes[20] ?? 0) ^ 1;
      await settledOf(store.put({ ...row, bytes }));
    });
    const store = await indexedDbStore(host, NAME, second);
    expect(await wordsOf(store, 'texts', 'a')).toBe('a secret');
    await expect(store.get('core', 'device')).rejects.toEqual(new StoreError('damaged'));
  });

  it('is asked for early, once, and beside a store that is open', async () => {
    const host = browser();
    await before(host);
    const { second, asked, says } = server();
    // One of before: nothing is asked early, and whoever has it open keeps it.
    const old = await indexedDbStore(host, NAME);
    expect(await storeNumber(host, NAME)).toBeNull();
    await isAllThere(old);
    await old.close();
    expect(await storeNumber(host, 'nobody')).toBeNull();
    await (await indexedDbStore(host, NAME, askedEarly(second, host, NAME))).close();
    expect(asked).toHaveLength(2);

    asked.length = 0;
    const early = askedEarly(second, host, NAME);
    await (await indexedDbStore(host, NAME, early)).close();
    expect(asked).toHaveLength(1);
    // The next opening asks for itself.
    await (await indexedDbStore(host, NAME, early)).close();
    expect(asked).toHaveLength(2);
    // An early question without an answer is asked once more.
    says.answer = (_, count) => (count === 3 ? new Error('no_answer') : partOf1);
    const partOf1: StorePart = { state: 'open', version: 4, part: partOf(1) };
    await isAllThere(await indexedDbStore(host, NAME, askedEarly(second, host, NAME)));
    expect(asked).toHaveLength(4);
  });
});

describe('what the server says of a part', () => {
  it('is read as it stands, and anything else is no answer', async () => {
    const given = { store: 'one', version: 4, isFirst: false };
    const asks: unknown[] = [];
    const said = (answer: unknown) =>
      askedParts((request) => {
        asks.push(request);
        return Promise.resolve(answer);
      }).ask(given);
    const part = toBase64Url(partOf(7));
    expect(await said({ state: 'open', version: 4, part })).toEqual({
      state: 'open',
      version: 4,
      part: partOf(7),
    });
    expect(asks).toEqual([
      { method: 'POST', path: '/protected-stores/part', query: {}, body: given, mostBytes: 4096 },
    ]);
    for (const state of ['aside', 'over', 'none']) expect(await said({ state })).toEqual({ state });
    const mayAsk = { state: 'aside', canBeLetIn: true };
    expect(await said(mayAsk)).toEqual(mayAsk);
    for (const canBeLetIn of [false, 'yes', null]) {
      expect(await said({ state: 'aside', canBeLetIn })).toEqual({ state: 'aside' });
    }
    for (const wrong of [
      null,
      {},
      { state: 'open', part },
      { state: 'open', version: 4, part: '?' },
    ]) {
      await expect(said(wrong)).rejects.toThrow('no_answer');
    }
  });
});

describe('a store with a passkey', () => {
  /** What stands for a passkey: whatever was sealed for another one, or under another name, is refused. */
  const sealFor =
    (devices: readonly string[], given: Uint8Array[] = []) =>
    (name: string, key: Uint8Array): Promise<readonly StoreKey[]> => {
      given.push(key);
      const sealed = (device: string) => toUtf8(JSON.stringify([device, name, [...key]]));
      return Promise.resolve(devices.map((device) => ({ device, sealed: sealed(device) })));
    };
  const touched = (mine: string): PasskeyKey => ({
    open(name, sealed) {
      const [device, of, key] = JSON.parse(fromUtf8(sealed)) as [string, string, number[]];
      return device === mine && of === name
        ? Promise.resolve(Uint8Array.from(key))
        : Promise.reject(new ProtectedError('archive_damaged'));
    },
  });
  const moved = async () => {
    const host = browser();
    await before(host);
    const { second, says } = server();
    return { host, second, says, store: await indexedDbStore(host, NAME, second) };
  };

  it('opens without the server, with each passkey of the list and no other', async () => {
    const { host, says, second, store } = await moved();
    const given: Uint8Array[] = [];
    await store.forPasskeys?.(['one', 'two'], sealFor(['one', 'two'], given));
    // It is not left in the memory.
    expect(given.map((key) => [...key].some((byte) => byte !== 0))).toEqual([false]);
    await store.close();
    expect((await storeNumber(host, NAME))?.passkeys).toEqual(['one', 'two']);

    says.answer = () => ({ state: 'aside' });
    await expect(indexedDbStore(host, NAME, second)).rejects.toEqual(new StoreError('part_aside'));
    says.answer = () => ({ state: 'aside', canBeLetIn: true });
    await expect(indexedDbStore(host, NAME, second)).rejects.toMatchObject({ canBeLetIn: true });
    for (const mine of ['one', 'two']) {
      const opened = await indexedDbStore(host, NAME, touched(mine));
      await isAllThere(opened);
      await opened.write([put('texts', 'b', mine)]);
      expect(await wordsOf(opened, 'texts', 'b')).toBe(mine);
      // It has not the bytes of the key, so it seals them for nobody.
      expect(opened.forPasskeys).toBeUndefined();
      await opened.close();
    }
    const other = indexedDbStore(host, NAME, touched('three'));
    await expect(other).rejects.toEqual(new StoreError('part_wrong'));
    // The server gives its part again, and it opens as before.
    says.answer = null;
    const again = await indexedDbStore(host, NAME, second);
    expect(await wordsOf(again, 'texts', 'b')).toBe('two');
  });

  it('opens after one touch, and keeps nothing of it', async () => {
    const { host, says, store } = await moved();
    await store.forPasskeys?.(['one'], sealFor(['one']));
    await store.close();
    says.answer = () => ({ state: 'aside' });
    for (const [mine, fails] of [
      ['one', null],
      ['two', 'part_wrong'],
    ] as const) {
      const held: string[] = [];
      const secret = { type: 'prf', credential: 'YQ', output: partOf(7) } as const;
      const opened = passkeyStore({
        host,
        name: NAME,
        secret,
        now: () => 1_000,
        core: {
          recovery: {
            hold: ({ type }) => {
              held.push(type);
              return Promise.resolve({ held: mine, credential: 'YQ' });
            },
            openHere: (_, name, sealed) => touched(mine).open(name, sealed),
            letGo: (one) => {
              held.push(one);
              return Promise.resolve();
            },
          },
        },
      });
      if (fails === null) await isAllThere(await opened);
      else await expect(opened).rejects.toEqual(new StoreError(fails));
      expect([held, [...secret.output]]).toEqual([['prf', mine], [...partOf(0)]]);
    }
  });

  it('writes when a passkey came or went, and forgets the one that went', async () => {
    const { host, second, store } = await moved();
    const given: Uint8Array[] = [];
    await store.forPasskeys?.([], sealFor([], given));
    expect(given).toHaveLength(0);
    await store.forPasskeys?.(['one'], sealFor(['one'], given));
    await store.forPasskeys?.(['one'], sealFor(['one'], given));
    expect(given).toHaveLength(1);
    await store.forPasskeys?.(['two'], sealFor(['one', 'two'], given));
    await store.close();
    const gone = indexedDbStore(host, NAME, touched('one'));
    await expect(gone).rejects.toEqual(new StoreError('part_wrong'));
    const last = await indexedDbStore(host, NAME, second);
    await last.forPasskeys?.([], sealFor([], given));
    expect(given).toHaveLength(2);
    await last.close();
    const none = indexedDbStore(host, NAME, touched('two'));
    await expect(none).rejects.toEqual(new StoreError('part_missing'));
    await isAllThere(await indexedDbStore(host, NAME, second));
  });

  it('keeps what a passkey says of itself apart from what is wrong with the store', async () => {
    const { host, store } = await moved();
    await store.forPasskeys?.(['one'], sealFor(['one']));
    await store.close();
    const over = new ProtectedError('passkey_cancelled');
    const opened = indexedDbStore(host, NAME, { open: () => Promise.reject(over) });
    await expect(opened).rejects.toBe(over);
    await isAllThere(await indexedDbStore(host, NAME, touched('one')));
  });

  it('has nothing to do with a store that has not moved', async () => {
    const host = browser();
    await before(host);
    const store = await indexedDbStore(host, NAME, touched('one'));
    await isAllThere(store);
    expect(store.forPasskeys).toBeUndefined();
    expect((await files(host)).version).toBe(STORE_VERSION);
  });
});
