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
export type Failing =
  | 'row'
  /** Each of these has a name of its own: what goes well under one says nothing of the others. */
  | 'accepting'
  | 'leaving'
  | 'gathering'
  /** Whether a passkey has brought somebody back is looked up. The chat itself goes on. */
  | 'returned'
  /** What stands in a chat the server names no more is asked for. */
  | 'lost'
  | 'reading'
  | 'writing'
  | 'waiting'
  | 'report'
  | 'errand'
  /** The server names the chat no more, and was asked whether it still has it. */
  | 'missing'
  /** The list of the own devices. It goes by the own chat, and says nothing of that chat's texts. */
  | 'own_step'
  /** The sealed copy, by the account. */
  | 'copy';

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
  /** Since when a chat waits for the other person, with a server that answers. */
  since?: UnixSeconds;
  /** Of a chat that waits. */
  why?: Why;
  /** The server has said how long. Nothing here ends it before. */
  isSaid?: boolean;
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
  readonly #hasText: (chat: Uuid) => boolean;
  /** When a rest was last ended early, for each chat. */
  readonly #woken = new Map<Uuid, UnixSeconds>();
  #wasBackAt: UnixSeconds | null = null;
  /**
   * `isStranger`: this person has not accepted whoever began that chat. `hasText`: something this person
   * wrote waits there.
   */
  constructor(
    now: () => UnixSeconds,
    isStranger: (chat: Uuid) => boolean,
    hasText: (chat: Uuid) => boolean,
  ) {
    this.#now = now;
    this.#isStranger = isStranger;
    this.#hasText = hasText;
  }
  #restOf(chat: Uuid, tries: number): number {
    if (this.#isStranger(chat)) return stepOf(CLIENT_PACE.strangerRestSeconds, tries);
    const pause = stepOf(CLIENT_PACE.restSeconds, tries);
    return this.#hasText(chat) ? Math.min(pause, CLIENT_PACE.longestWithTextSeconds) : pause;
  }
  /** While the server answers and nothing comes of it: short at first, and longer once it has been tried for hours. */
  #forOther(chat: Uuid, pause: number, since: UnixSeconds): number {
    const { restsForOther } = CLIENT_PACE;
    const [first] = restsForOther;
    if (pause < first.seconds || this.#isStranger(chat)) return pause;
    const passed = this.#now() - since;
    const longest = restsForOther.findLast(({ afterSeconds }) => afterSeconds <= passed) ?? first;
    return Math.max(pause, longest.seconds);
  }
  /** One noted by a clock that was ahead counts from now. */
  #sinceOf(key: string): UnixSeconds {
    const now = this.#now();
    return Math.min(this.#all.get(key)?.since ?? now, now);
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
    const pause = this.#restOf(chat, tries);
    return this.#rest({ chat, what, tries: tries + 1, until: this.#now() + pause, pause });
  }
  /** How often in a row it came to nothing. */
  triesOf(what: Failing, chat: Uuid): number {
    return this.#triesOf(`${what}/${chat}`);
  }
  /**
   * The server has no time for it now. That is no fault: it is tried again when the server says, and not
   * every few seconds when it says so again and again.
   */
  putOff(what: Failing, chat: Uuid, seconds: number | null): Rest {
    const tries = this.#triesOf(`${what}/${chat}`);
    const pause = Math.max(seconds ?? 0, stepOf(CLIENT_PACE.retrySeconds, tries));
    const until = this.#now() + pause;
    return this.#rest({ chat, what, tries: tries + 1, until, pause, isSaid: seconds !== null });
  }
  /**
   * The texts of a chat wait. `atLeast`: what is known of the time before which nothing changes. `isForOther`: the
   * server has answered, and asking it again soon would change nothing.
   */
  waits(chat: Uuid, why: Omit<Why, 'since'>, atLeast: number | null, isForOther: boolean): Rest {
    const before = this.whyOf(chat);
    // The person has a device now, and is never without one again: that can end a wait only once.
    const isFound =
      before?.reason === 'no_protected_device' && why.reason !== 'no_protected_device';
    const tries = isFound ? 0 : this.#triesOf(`waiting/${chat}`);
    const since = isFound ? this.#now() : this.#sinceOf(`waiting/${chat}`);
    const short =
      why.reason === 'later' ? stepOf(CLIENT_PACE.retrySeconds, tries) : this.#restOf(chat, tries);
    const step = isForOther ? this.#forOther(chat, short, since) : short;
    const pause = Math.max(atLeast ?? 0, step);
    const isSame = before?.reason === why.reason && before.account === why.account;
    const whySince = isSame ? before.since : this.#now();
    const until = this.#now() + pause;
    const rest = { chat, tries: tries + 1, until, pause, why: { ...why, since: whySince } };
    return this.#rest({ what: 'waiting', ...rest, ...(isForOther ? { since } : {}) });
  }
  /** The person looks at the application, or there is a connection again: every chat is tried now. */
  look(): void {
    for (const chat of new Set([...this.#all.values()].map((rest) => rest.chat))) this.wake(chat);
  }
  /** The server or the network was away, and answers again. False when nothing is to be tried by it. */
  back(): boolean {
    const now = this.#now();
    const last = this.#wasBackAt;
    const isRecent = last !== null && last <= now && now - last < CLIENT_PACE.backAgainSeconds;
    const at = isRecent ? last + CLIENT_PACE.backAgainSeconds : now;
    if (!isRecent) this.#wasBackAt = now;
    let hasRested = false;
    for (const chat of new Set([...this.#all.values()].map((rest) => rest.chat))) {
      if (!this.#isStranger(chat) && this.#endAt(chat, at)) hasRested = true;
    }
    return hasRested && !isRecent;
  }
  /** Nothing of that chat rests longer than until then. */
  #endAt(chat: Uuid, at: UnixSeconds): boolean {
    let hasRested = false;
    for (const rest of this.#all.values()) {
      if (rest.chat !== chat || rest.isSaid === true || rest.what === 'row') continue;
      if (this.#now() + pauseUntil(rest.until, this.#now(), rest.pause) <= at) continue;
      rest.until = at;
      hasRested = true;
    }
    return hasRested;
  }
  /**
   * Something says that it is worth another try. The rests of that chat end, once in a while: nobody makes
   * this device ask without end by it. The next rest is no shorter than it would have been. False when
   * nothing of the chat rests. It is false as well when it was tried a moment ago: then it is tried again as
   * soon as that is a while ago.
   */
  wake(chat: Uuid): boolean {
    if (this.#isStranger(chat)) return false;
    const now = this.#now();
    const last = this.#woken.get(chat);
    const { wakeAgainSeconds } = CLIENT_PACE;
    // It lies ahead when it was put off by this very function, and no further than that.
    const isAhead = last !== undefined && last > now && last - now <= wakeAgainSeconds;
    if (last !== undefined && (isAhead || (last <= now && now - last < wakeAgainSeconds))) {
      const next = isAhead ? last : last + wakeAgainSeconds;
      if (this.#endAt(chat, next)) this.#woken.set(chat, next);
      return false;
    }
    const hasRested = this.#endAt(chat, now);
    if (hasRested) this.#woken.set(chat, now);
    return hasRested;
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
  /** The same chat goes on under another id. What was in vain counts there, and it is tried there once at once. */
  moved(from: Uuid, to: Uuid): Rest[] {
    const all = [...this.#all.values()].filter(({ chat }) => chat === from);
    return all.map((rest) => {
      this.#all.delete(`${rest.what}/${from}`);
      return this.#rest({
        ...rest,
        chat: to,
        ...(rest.isSaid === true ? {} : { until: Math.min(rest.until, this.#now()) }),
      });
    });
  }
  /** Its rest is over, and how often it came to nothing stays counted. */
  mayBeNow(what: Failing, chat: Uuid): void {
    const rest = this.#all.get(`${what}/${chat}`);
    if (rest !== undefined) rest.until = Math.min(rest.until, this.#now());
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
