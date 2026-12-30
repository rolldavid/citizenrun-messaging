import type { UnixSeconds, Uuid } from '../types.ts';
import type { WaitReason } from './rows.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, stopsAll } from './post.ts';

/**
 * Seconds until a time that was noted before. One that lies further ahead than any pause is was noted by a
 * clock that went wrong since, or is right again: nobody waits for it.
 */
export const pauseUntil = (at: UnixSeconds, now: UnixSeconds, longest: number): number =>
  at - now > longest ? 0 : Math.max(0, at - now);

/**
 * What fails of a chat: its row in the list, reading it, what it has to say, or a word about it. With
 * `waiting` nothing has failed: its texts wait for something, and it is looked at later and later.
 */
export type Failing = 'row' | 'accepting' | 'reading' | 'writing' | 'waiting' | 'report' | 'errand';

/**
 * Chats on which the server fails, or about which it says what makes no sense. Each rests by itself, a
 * little longer each time, and the others go on.
 */
const stepOf = (steps: readonly number[], tries: number): number =>
  steps[Math.min(tries, steps.length - 1)] ?? 0;
export type Rest = {
  chat: Uuid;
  what: Failing;
  tries: number;
  until: UnixSeconds;
  /** How long it was to be when it began. A clock that jumps makes no rest longer. */
  pause: number;
  /** Of a chat that waits. */
  why?: Why;
};
/**
 * What a chat waits for, and since when. `stood` is what this device knew of it when it was looked at:
 * when that is another thing now, the pause is over.
 */
export type Why = {
  reason: WaitReason;
  account: Uuid | null;
  since: UnixSeconds;
  stood: string;
};
export class Rests {
  readonly #all = new Map<string, Rest>();
  readonly #doubts = new Set<string>();
  readonly #now: () => UnixSeconds;
  readonly #isStranger: (chat: Uuid) => boolean;
  /** `isStranger`: this person has not accepted whoever began that chat. */
  constructor(now: () => UnixSeconds, isStranger: (chat: Uuid) => boolean) {
    this.#now = now;
    this.#isStranger = isStranger;
  }
  /** What was noted before the application was closed. Whom the person knows is tried again at once. */
  begin(all: readonly Rest[]): void {
    for (const one of all) {
      const until = this.#isStranger(one.chat) ? one.until : this.#now();
      this.#all.set(`${one.what}/${one.chat}`, { ...one, until });
    }
  }
  /** One that is tried in the middle of its rest, for the person wants it, makes the next one no longer. */
  #triesOf(key: string): number {
    const rest = this.#all.get(key);
    if (rest === undefined) return 0;
    return pauseUntil(rest.until, this.#now(), rest.pause) > 0 ? rest.tries - 1 : rest.tries;
  }
  failed(what: Failing, chat: Uuid): Rest {
    const key = `${what}/${chat}`;
    const tries = this.#triesOf(key);
    const steps = this.#isStranger(chat)
      ? CLIENT_PACE.strangerRestSeconds
      : CLIENT_PACE.restSeconds;
    const pause = stepOf(steps, tries);
    return this.#rest({ chat, what, tries: tries + 1, until: this.#now() + pause, pause });
  }
  /**
   * The server has no time for it now. That is no fault: it is tried again when the server says, and not
   * every few seconds when it says so again and again.
   */
  putOff(what: Failing, chat: Uuid, seconds: number | null): Rest {
    const tries = this.#triesOf(`${what}/${chat}`);
    const pause = Math.max(seconds ?? 0, stepOf(CLIENT_PACE.retrySeconds, tries));
    return this.#rest({ chat, what, tries: tries + 1, until: this.#now() + pause, pause });
  }
  /** The texts of a chat wait. `atLeast`: what is known of the time before which nothing changes. */
  waits(chat: Uuid, why: Omit<Why, 'since'>, atLeast: number | null): Rest {
    const tries = this.#triesOf(`waiting/${chat}`);
    const before = this.whyOf(chat);
    const { retrySeconds, restSeconds } = CLIENT_PACE;
    const steps = why.reason === 'later' ? retrySeconds : restSeconds;
    const pause = Math.max(atLeast ?? 0, stepOf(steps, tries));
    const isSame = before?.reason === why.reason && before.account === why.account;
    const since = isSame ? before.since : this.#now();
    const until = this.#now() + pause;
    const rest = { chat, tries: tries + 1, until, pause, why: { ...why, since } };
    return this.#rest({ what: 'waiting', ...rest });
  }
  /** The person looks at the application: what waits is looked at now, but for what just was. */
  look(): void {
    const longest = Math.max(...CLIENT_PACE.retrySeconds);
    for (const rest of this.#all.values()) {
      const isNew = this.#now() - (rest.until - rest.pause) < longest;
      if (rest.what === 'waiting' && !isNew) rest.until = Math.min(rest.until, this.#now());
    }
  }
  /** False as well when something about the chat is another thing than when it was looked at. */
  isWaiting(chat: Uuid, stands: string): boolean {
    return this.isResting('waiting', chat) && this.whyOf(chat)?.stood === stands;
  }
  whyOf(chat: Uuid): Why | null {
    return this.#all.get(`waiting/${chat}`)?.why ?? null;
  }
  #rest(rest: Rest): Rest {
    this.#all.set(`${rest.what}/${rest.chat}`, rest);
    return rest;
  }
  /** False when nothing was wrong before. */
  went(what: Failing, chat: Uuid): boolean {
    this.#doubts.delete(`${what}/${chat}`);
    if (!this.#all.delete(`${what}/${chat}`)) return false;
    // Where the server is well again for one, it may be for the others: they are tried now. Not those of
    // strangers, who could make this device ask without end by it.
    if (this.#isStranger(chat)) return true;
    for (const one of this.#all.values()) {
      if (one.what === what && !this.#isStranger(one.chat)) one.until = this.#now();
    }
    return true;
  }
  /** The person reads that this chat could not be opened. */
  isSaid(chat: Uuid): boolean {
    return (this.#all.get(`reading/${chat}`)?.tries ?? 0) >= CLIENT_PACE.failuresUntilSaid;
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
    const rest = this.#all.get(`${what}/${chat}`);
    return rest !== undefined && pauseUntil(rest.until, this.#now(), rest.pause) > 0;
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
export type InParts<T, A> = {
  given: A[];
  alone: T[];
  left: T[];
  /** The last clear no to a single one: it is an answer, and no fault. */
  refusal: PostError | null;
};

/**
 * Asks for several things in one request. When the server fails on it twice, each half is asked for by
 * itself, down to the single ones it fails on.
 */
export async function inParts<T, A>(
  all: readonly T[],
  ask: (part: readonly T[]) => Promise<A>,
): Promise<InParts<T, A>> {
  const came: InParts<T, A> = { given: [], alone: [], left: [], refusal: null };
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
      // One that is refused spoils the whole request as well.
      const isOfOne = error instanceof PostError && error.code !== 'later' && !stopsAll(error);
      if (!isOfOne) throw error;
      inARow += 1;
      if (!isAgain) {
        await attempt(part, true);
      } else if (part.length === 1) {
        came.alone.push(...part);
        if (error.code === 'refused') came.refusal = error;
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
