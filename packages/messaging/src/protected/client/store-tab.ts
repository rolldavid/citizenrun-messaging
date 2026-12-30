import { fromBase64Url, toBase64Url, toUtf8 } from './bytes.ts';
import type { Locks } from './one-of-many.ts';
import { openRows, settled } from './store-indexed-db.ts';
import type { IdbHost } from './store-indexed-db.ts';
import { memoryStore } from './store-memory.ts';
import { sealedStore } from './store-sealed.ts';
import type { DeviceStore } from './store.ts';
import { readWebKey, webSealer } from './web-sealer.ts';

// "Only for now": what a browser keeps until its last tab with the private chats is closed. The rows lie
// in the browser's database, all of them sealed, those of the core once more. Their key is kept in the
// `sessionStorage` of the tab alone: it outlasts a reload and goes with the tab. What is left then can be
// opened by nobody, and is taken away the next time.
//
// A script of this very site can read that key, which it cannot in a browser the person trusts. A browser
// that brings its tabs back after a crash brings the key back with them.

/** Fits a browser's `sessionStorage`. */
export interface TabStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export type TabHost = IdbHost & { storage: TabStorage };

export interface TabSession {
  /** Goes on with the session of this tab, or begins one and takes away whatever another has left. */
  open(): Promise<DeviceStore>;
  /** For `shared` of `oneOfMany`: the tabs beside this one hold the session with it. */
  give(): string | null;
  take(given: unknown): void;
}

/** One for all accounts: whoever begins a session here ends the one before. */
const NAME = 'private-chats-session';
const KEY_BYTES = 32;
const PROBE = 'session';

export function tabSession(host: TabHost): TabSession {
  const { storage, crypto, factory } = host;
  const held = (): Uint8Array | null => {
    const key = fromBase64Url(storage.getItem(NAME) ?? '');
    return key?.length === KEY_BYTES ? key : null;
  };
  const openWith = async (key: Uint8Array): Promise<DeviceStore> => {
    const { rows } = await openRows(host, NAME);
    const store = sealedStore(rows, webSealer(crypto, await readWebKey(crypto, key)), true);
    return {
      ...store,
      async erase() {
        storage.removeItem(NAME);
        await store.erase();
      },
    };
  };

  return {
    async open() {
      let known: Uint8Array | null;
      try {
        known = held();
      } catch {
        // This browser keeps nothing for a tab: a reload ends the session.
        return memoryStore();
      }
      if (known !== null) {
        const store = await openWith(known);
        const isMine = await store.get('notes', PROBE).then(
          (row) => row !== null,
          () => false,
        );
        if (isMine) return store;
        await store.close();
      }
      await settled(factory.deleteDatabase(NAME));
      const key = new Uint8Array(KEY_BYTES);
      crypto.getRandomValues(key);
      storage.setItem(NAME, toBase64Url(key));
      const store = await openWith(key);
      const row = { group: PROBE, order: 0, bytes: toUtf8(PROBE) };
      await store.write([{ table: 'notes', key: PROBE, row }]);
      return store;
    },
    give: () => {
      try {
        return storage.getItem(NAME);
      } catch {
        return null;
      }
    },
    take(given) {
      if (typeof given !== 'string') return;
      try {
        storage.setItem(NAME, given);
      } catch {
        // Then this tab begins its own once the other is closed.
      }
    },
  };
}

/**
 * Takes away what a session that has ended left here. For the start of the application, before anybody
 * opens private chats; `pages` is the name given to `oneOfMany`. A session that is open, or that belongs
 * to this tab, stays.
 */
export async function removeEndedSession(
  host: Pick<TabHost, 'factory' | 'storage'> & { locks: Locks },
  pages: string,
): Promise<void> {
  try {
    if (host.storage.getItem(NAME) !== null) return;
  } catch {
    return;
  }
  await host.locks.request(pages, { ifAvailable: true }, async (lock) => {
    if (lock !== null) await settled(host.factory.deleteDatabase(NAME));
  });
}
