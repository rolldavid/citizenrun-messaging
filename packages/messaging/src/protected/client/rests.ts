import type { UnixSeconds, Uuid } from '../types.ts';
import { CLIENT_PACE } from './pace.ts';
import { ServerFault } from './post.ts';

/**
 * Seconds until a time that was noted before. One that lies further ahead than any pause is was noted by a
 * clock that went wrong since, or is right again: nobody waits for it.
 */
export const pauseUntil = (at: UnixSeconds, now: UnixSeconds, longest: number): number =>
  at - now > longest ? 0 : Math.max(0, at - now);

/** What fails of a chat: its row in the list, reading it, what it has to say, or a word about it. */
export type Failing = 'row' | 'accepting' | 'reading' | 'writing' | 'report' | 'errand';

/**
 * Chats on which the server fails, or about which it says what makes no sense. Each rests by itself, a
 * little longer each time, and the others go on. After the application was opened again all are tried.
 */
export class Rests {
  readonly #all = new Map<
    string,
    { chat: Uuid; what: Failing; tries: number; until: UnixSeconds }
  >();
  readonly #doubts = new Set<string>();
  readonly #now: () => UnixSeconds;
  constructor(now: () => UnixSeconds) {
    this.#now = now;
  }
  failed(what: Failing, chat: Uuid): void {
    const key = `${what}/${chat}`;
    const { tries = 0 } = this.#all.get(key) ?? {};
    const { restSeconds } = CLIENT_PACE;
    const pause = restSeconds[Math.min(tries, restSeconds.length - 1)] ?? 0;
    this.#all.set(key, { chat, what, tries: tries + 1, until: this.#now() + pause });
  }
  went(what: Failing, chat: Uuid): void {
    this.#doubts.delete(`${what}/${chat}`);
    if (!this.#all.delete(`${what}/${chat}`)) return;
    // Where the server is well again for one, it may be for the others: they are tried now.
    for (const one of this.#all.values()) if (one.what === what) one.until = this.#now();
  }
  /** The server failed on this one and on every other: whose fault it is cannot be said. */
  doubted(what: Failing, chat: Uuid): void {
    const key = `${what}/${chat}`;
    this.#doubts.delete(key);
    this.#doubts.add(key);
  }
  /** Those in doubt come last, so that they never keep the others from their turn. */
  inOrder<T extends { chat: Uuid }>(what: Failing, all: readonly T[]): T[] {
    const doubts = [...this.#doubts];
    const rank = ({ chat }: T): number => doubts.indexOf(`${what}/${chat}`);
    return [...all].sort((a, b) => rank(a) - rank(b));
  }
  isResting(what: Failing, chat: Uuid): boolean {
    const until = this.#all.get(`${what}/${chat}`)?.until ?? 0;
    return pauseUntil(until, this.#now(), Math.max(...CLIENT_PACE.restSeconds)) > 0;
  }
  /**
   * Seconds until the first of them is tried again; null when there is none. One whose rest was over
   * when the round began had its turn in it.
   */
  nextAfter(begun: UnixSeconds): number | null {
    const times = [...this.#all.values()].filter(
      ({ what, until }) => what !== 'row' && until > begun,
    );
    if (times.length === 0) return null;
    return Math.max(1, Math.min(...times.map(({ until }) => until)) - this.#now());
  }
  /** For tests and for whoever looks for a fault. No screen shows it. */
  get all(): readonly { chat: Uuid; what: Failing; tries: number }[] {
    return [...this.#all.values()].map(({ chat, what, tries }) => ({ chat, what, tries }));
  }
}

/** What came of a request in parts. `left` was not asked for: the server failed too often in a row. */
export type InParts<T, A> = { given: A[]; alone: T[]; left: T[] };

/**
 * Asks for several things in one request. When the server fails on it twice, each half is asked for by
 * itself, down to the single ones it fails on.
 */
export async function inParts<T, A>(
  all: readonly T[],
  ask: (part: readonly T[]) => Promise<A>,
): Promise<InParts<T, A>> {
  const came: InParts<T, A> = { given: [], alone: [], left: [] };
  let inARow = 0;
  const attempt = async (part: readonly T[], isAgain: boolean): Promise<void> => {
    if (inARow >= CLIENT_PACE.faultsInARow) {
      came.left.push(...part);
      return;
    }
    try {
      came.given.push(await ask(part));
      inARow = 0;
    } catch (error) {
      if (!(error instanceof ServerFault)) throw error;
      inARow += 1;
      if (!isAgain) {
        await attempt(part, true);
      } else if (part.length === 1) {
        came.alone.push(...part);
      } else {
        const half = Math.ceil(part.length / 2);
        await attempt(part.slice(0, half), true);
        await attempt(part.slice(half), true);
      }
    }
  };
  if (all.length > 0) await attempt(all, false);
  return came;
}
