import { fromBase64Url } from './bytes.ts';
import type { PostRequest } from './http-post.ts';
import { storeNumber } from './store-indexed-db.ts';
import type { IdbHost } from './store-indexed-db.ts';

// The server's part of the key of a browser's store. It is worked out by the server for one account and
// one store, given to a live session at every start of a page, and written down nowhere in the browser.

export type StorePart =
  | { state: 'open'; version: number; part: Uint8Array }
  /** The person signed out everywhere: only a proof opens it again. */
  | { state: 'aside' }
  /** The time for that is over. */
  | { state: 'over' }
  /** The server has no such part to give. */
  | { state: 'none' };

export interface SecondKey {
  /** `version`: the one the store was sealed with, null for the newest. Fails when nobody answers. */
  ask(given: { store: string; version: number | null; isFirst: boolean }): Promise<StorePart>;
}

/** In place of the server's part, after a touch: `recovery.openHere` of a core that has no records. */
export interface PasskeyKey {
  open(name: string, sealed: Uint8Array): Promise<Uint8Array>;
}

/** An answer has a few hundred bytes. */
const MOST_BYTES = 4_096;

/** Asks the application's own server. What it cannot read counts as no answer. */
export function askedParts(request: (request: PostRequest) => Promise<unknown>): SecondKey {
  return {
    async ask(given) {
      const said = (await request({
        method: 'POST',
        path: '/protected-stores/part',
        query: {},
        body: given,
        mostBytes: MOST_BYTES,
      })) as { state?: unknown; version?: unknown; part?: unknown } | null;
      const { state, version, part } = said ?? {};
      if (state === 'aside' || state === 'over' || state === 'none') return { state };
      const bytes = typeof part === 'string' ? fromBase64Url(part) : null;
      if (state !== 'open' || typeof version !== 'number' || bytes === null) {
        throw new Error('no_answer');
      }
      return { state, version, part: bytes };
    },
  };
}

/**
 * Asks at once for the part of a store that is here already, while the page still waits for other things.
 * Its answer is good for one opening of this store; everything else is asked for as it comes.
 */
export function askedEarly(
  second: SecondKey,
  host: Pick<IdbHost, 'factory'>,
  name: string,
): SecondKey {
  let early: Promise<{ store: string; version: number; part: StorePart } | null> | null =
    storeNumber(host, name).then(
      async (held) =>
        held && {
          store: held.store,
          version: held.version,
          part: await second.ask({ store: held.store, version: held.version, isFirst: false }),
        },
    );
  // It is looked at when the store opens.
  early.catch(() => undefined);
  return {
    async ask(given) {
      const begun = early;
      early = null;
      const found = await begun?.catch(() => null);
      return found?.store === given.store && found.version === given.version
        ? found.part
        : second.ask(given);
    },
  };
}
