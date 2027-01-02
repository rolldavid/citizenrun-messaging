import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ContactView,
  LogName,
  LogProof,
  NamedLogState,
  OwnLogCheck,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { BEGUN, askedOf, noteInVain } from './asked.ts';
import type { Asked } from './asked.ts';
import type { Kept, Move } from './kept.ts';
import type { Lists } from './lists.ts';
import { hasTextWaiting } from './views.ts';
import { namesOf, plainHandle } from './names.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, ServerFault } from './post.ts';
import type { Post } from './post.ts';
import type { ChatRow } from './rows.ts';

// The log of keys as this device asks it: whose list and handle are due, its own once a day, and the states that
// others named. The core judges every answer, and the texts of nobody wait for one.

const GROUP = 'log';
const DAY = 86_400;
/**
 * Questions for one name alone that came to nothing. Each is one miss as soon as the log confirms anything else
 * after it, in this look or a later one: then it is there, and silent about this name.
 */
type Open = { account: Uuid; of: readonly ('list' | 'handle')[] };
const OPEN = `${GROUP}/open`;
const openKey = (account: Uuid): string => `${OPEN}/${account}`;

/**
 * The server has given a reason why it says nothing of this person: blocked, suspended, closed. Then nobody writes in
 * those chats any more. How far each of them was when it said so, and whether somebody wrote there after it once,
 * until the log confirms this person again.
 */
type Excuse = { places: Readonly<Record<Uuid, number>>; wentOn: boolean };
const excuseKey = (account: Uuid): string => `${GROUP}/excuse/${account}`;

/** The log gave nothing that holds, from the first question to the last one, none of them longer than a day apart. */
type Silence = { since: UnixSeconds; last: UnixSeconds };
const SILENCE = `${GROUP}/silence`;

/** Names asked for on one day. */
type Today = { since: UnixSeconds; pairs: number; members: number };
const TODAY = `${GROUP}/today`;
/** The last look at the own name. `missingSince`: the log has answered since, and never had this name. */
type OwnLook = {
  at: UnixSeconds;
  result: OwnLogCheck['result'] | null;
  missingSince: UnixSeconds | null;
};
const OWN = `${GROUP}/own`;
const NAMED_AT = `${GROUP}/named-at`;
const HAD_LIST = `${GROUP}/had-list`;
/** A state that somebody named and the log did not give, or gave another root of. */
type Word = {
  chat: Uuid;
  account: Uuid;
  since: UnixSeconds;
  count: number;
  countedAt: UnixSeconds;
  isOther: boolean;
  /** The log has signed another root of that epoch: nothing that comes after takes this back. */
  isForGood: boolean;
};
const WORDS = `${GROUP}/words`;
const wordKey = (chat: Uuid, account: Uuid): string => `${WORDS}/${chat}/${account}`;

/** A time that lies ahead was noted by a clock that was wrong. */
const isOver = (since: UnixSeconds, seconds: number, now: UnixSeconds): boolean =>
  since > now || now - since >= seconds;

/** `isOpen`: the log has not confirmed all of it. */
type Due = { account: Uuid; isPair: boolean; asked: Asked; isOpen: boolean };

/**
 * Of the people of groups: whoever the log did not confirm the last time, and who has written since. At least half of
 * the day is for the others, whoever was asked for the longest ago first, or nobody would ever come to them.
 */
function ofGroups(due: readonly Due[], left: number): Due[] {
  const isDoubted = ({ asked }: Due): boolean => asked.doubts > 0;
  const isFirst = (one: Due): boolean => isDoubted(one) || one.asked.wroteAt != null;
  const first = due
    .filter(isFirst)
    .toSorted((one, two) => Number(isDoubted(two)) - Number(isDoubted(one)));
  const others = due.filter((one) => !isFirst(one));
  const some = first.slice(0, left - Math.min(others.length, Math.ceil(left / 2)));
  return [...some, ...others.slice(0, left - some.length)];
}

export class KeyLog {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #lists: Lists;
  readonly #now: () => UnixSeconds;
  readonly #hasKeys: boolean;
  /** Another device of this person may have changed the own list: it is read again. */
  readonly #readOwnList: () => Promise<void>;
  readonly #later: (seconds: number, work: () => void) => () => void;
  readonly #mayAsk: () => boolean;
  readonly #run: (work: () => Promise<void>) => Promise<void>;
  #asking: Promise<void> | null = null;
  #cancel: (() => void) | null = null;
  #isClosed = false;
  #nextAt: UnixSeconds = 0;
  /** It gave nothing that holds the last time. Then it is asked for the own name first. */
  #isSilent = false;
  /** Whom the log has confirmed something about since the last question. */
  readonly #heard = new Set<Uuid>();
  /** What the log says of this account, for the screens. */
  own: OwnLogCheck['result'] | null = null;
  /** See `DevicePageView.hadListAt`. */
  hadListAt: UnixSeconds | null = null;

  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    lists: Lists;
    now: () => UnixSeconds;
    hasKeys: boolean;
    later: (seconds: number, work: () => void) => () => void;
    /** Whether the engine is well, open and on the list of its person. */
    mayAsk: () => boolean;
    /** Takes whatever fails in it as the engine takes a fault, and tells the screens what has changed. */
    run: (work: () => Promise<void>) => Promise<void>;
    readOwnList: () => Promise<void>;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#lists = input.lists;
    this.#now = input.now;
    this.#hasKeys = input.hasKeys;
    this.#later = input.later;
    this.#mayAsk = input.mayAsk;
    this.#run = input.run;
    this.#readOwnList = input.readOwnList;
  }
  /** Beside the rounds of the engine, one look at a time. Each one says when the next is due. */
  ask(): void {
    if (this.#isClosed || this.#asking !== null || !this.#mayAsk()) return;
    this.#cancel?.();
    this.#cancel = null;
    this.#asking = this.#run(async () => {
      const seconds = await this.#look();
      if (this.#isClosed || seconds === null) return;
      this.#cancel = this.#later(Math.max(1, seconds), () => {
        this.#cancel = null;
        this.ask();
      });
    }).finally(() => {
      this.#asking = null;
    });
  }
  /** Nothing is asked from here on. Done when the last look is. */
  async close(): Promise<void> {
    this.#isClosed = true;
    this.#cancel?.();
    await this.#asking;
  }
  /** A proof that holds, with any list this device has read. */
  heard(account: Uuid): void {
    this.#heard.add(account);
  }
  async begin(): Promise<void> {
    if (!this.#hasKeys) return;
    this.own = ((await this.#kept.get('notes', OWN)) as OwnLook | null)?.result ?? null;
    this.hadListAt = (await this.#kept.get('notes', HAD_LIST)) as UnixSeconds | null;
  }
  /** Something may be due sooner than it was: the next round looks. */
  lookSoon(): void {
    this.#nextAt = 0;
  }

  /**
   * Whether the devices of somebody are not confirmed: the log was asked, and does not stand behind them or is
   * silent. Nobody is told more than that. See `PersonView.isUnproved`.
   */
  async isUnproved({ account, log }: ContactView): Promise<boolean> {
    if (!this.#hasKeys || log === null || (await this.#isOverWith(account))) return false;
    if (log.says === 'differs') return true;
    const words = await this.#words();
    if (words.some((word) => word.account === account && word.isOther)) return true;
    const asked = await askedOf(this.#kept, account);
    // The first answer is a moment away.
    if (asked.at === 0 && !this.#isSilent) return false;
    const excuse = await this.#excuseOf(account);
    const isExcused = excuse !== null && !excuse.isMoved && !excuse.wentOn;
    if (!isExcused && (await this.#isLongInVain(asked, log.agreedAt))) return true;
    return log.says !== 'agrees' || (asked.handle !== null && (await this.#wantsHandle(account)));
  }

  /** The log agreed once, and all that it was asked for some days since came to nothing. */
  async #isLongInVain(
    { at, doubts, vainSince = null }: Asked,
    agreedAt: UnixSeconds | null,
  ): Promise<boolean> {
    const { logMarkAfterSeconds } = CLIENT_PACE;
    if (!isOver(agreedAt ?? 0, logMarkAfterSeconds, this.#now())) return false;
    const isVain = vainSince !== null && at - vainSince >= logMarkAfterSeconds;
    if (isVain && doubts >= PROTECTED_LIMITS.logMisses) return true;
    const silence = (await this.#kept.get('notes', SILENCE)) as Silence | null;
    return silence !== null && silence.last - silence.since >= logMarkAfterSeconds;
  }

  /**
   * Nothing of it stops a round, and whatever fails is asked for another time. Gives the seconds until the next
   * look.
   */
  async #look(): Promise<number | null> {
    if (!this.#hasKeys) return null;
    const now = this.#now();
    const { logLookAgainSeconds, logSilentSeconds } = CLIENT_PACE;
    // A clock that went back waits for nothing that was noted before.
    if (this.#nextAt > now && this.#nextAt - now <= DAY) {
      // A text may have named a state since.
      this.#nextAt = Math.min(this.#nextAt, (await this.#namedDue()) ?? this.#nextAt);
      if (this.#nextAt > now) return this.#nextAt - now;
    }
    try {
      await this.#countOpen(await this.#open());
      const people = await this.#people();
      const wasOpen = new Set((await this.#open()).map(({ account }) => account));
      // Whoever it was silent about comes first: else a server could be silent from there on each time.
      const again = this.#dueOf(people.filter(({ account }) => wasOpen.has(account)));
      await this.#askAlone(again);
      const isThere = !this.#isSilent || (await this.#answers());
      if (isThere) {
        // What the server refuses in one of them keeps nothing back of the others.
        const parts = [
          () => this.#lookAtPeople(new Set(again.map(({ account }) => account))),
          () => this.#lookAtOwn(),
          () => this.#settleNamed(),
        ];
        for (const part of parts) {
          await part().catch((error: unknown) => {
            if (!(error instanceof PostError)) throw error;
          });
        }
      }
      const next = this.#isSilent ? now + logSilentSeconds : await this.#nextDue();
      this.#nextAt = Math.max(next, now + logLookAgainSeconds);
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      this.#nextAt = now + logSilentSeconds;
    }
    return this.#nextAt - now;
  }

  // ------------------------------------------------------------------------------------------- people

  /** Those of the own chats whose list this device knows, chats of two first. */
  async #people(): Promise<Due[]> {
    const pairs = new Set<Uuid>();
    const others = new Set<Uuid>();
    const self = this.#core.device.account;
    for (const { kind, people, isOver: hasEnded } of this.#kept.chats.values()) {
      if (kind === 'own' || hasEnded) continue;
      for (const account of people) {
        if (account !== self && !this.#kept.blocked.has(account)) {
          (kind === 'dm' ? pairs : others).add(account);
        }
      }
    }
    const all: Due[] = [];
    for (const account of new Set([...pairs, ...others])) {
      const { log } = await this.#core.lists.contact(account, this.#now());
      if (log === null) continue;
      const isPair = pairs.has(account);
      const asked = await askedOf(this.#kept, account);
      const isOpen = log.says !== 'agrees' || (isPair && (await this.#wantsHandle(account)));
      all.push({ account, isPair, asked, isOpen });
    }
    return all;
  }
  #pauseOf({ isOpen, asked }: Due): number {
    const { logAgainSeconds, logDoubtSeconds } = CLIENT_PACE;
    if (!isOpen) return logAgainSeconds;
    const step = Math.min(asked.doubts, logDoubtSeconds.length) - 1;
    return logDoubtSeconds[Math.max(0, step)] ?? logAgainSeconds;
  }
  async #wantsHandle(account: Uuid): Promise<boolean> {
    const names = await namesOf(this.#kept, account);
    return (
      names !== null &&
      (await askedOf(this.#kept, account)).handle !== plainHandle(names.now.handle)
    );
  }
  async #today(): Promise<Today> {
    const now = this.#now();
    const noted = (await this.#kept.get('notes', TODAY)) as Today | null;
    return noted === null || isOver(noted.since, DAY, now)
      ? { since: now, pairs: 0, members: 0 }
      : noted;
  }
  #leftOf({ pairs, members }: Today): { pairs: number; members: number } {
    return {
      pairs: Math.max(0, CLIENT_PACE.logPairsPerDay - pairs),
      members: Math.max(0, CLIENT_PACE.logMembersPerDay - members),
    };
  }
  async #nextDue(): Promise<UnixSeconds> {
    const now = this.#now();
    const today = await this.#today();
    const { pairs, members } = this.#leftOf(today);
    const people = (await this.#people()).map((one) =>
      (one.isPair ? pairs : members) > 0
        ? Math.min(one.asked.at, now) + this.#pauseOf(one)
        : today.since + DAY,
    );
    const own = (await this.#kept.get('notes', OWN)) as OwnLook | null;
    const named = (await this.#namedDue()) ?? now + DAY;
    return Math.min(
      now + DAY,
      named,
      ...people,
      Math.min(own?.at ?? now, now) + this.#ownPause(own),
    );
  }

  /** Those whose time has come, chats of two first and then whoever was asked for the longest ago. */
  #dueOf(people: readonly Due[]): Due[] {
    const now = this.#now();
    return people
      .filter((one) => isOver(one.asked.at, this.#pauseOf(one), now))
      .toSorted(
        (one, two) =>
          Number(two.isPair) - Number(one.isPair) ||
          one.asked.at - two.asked.at ||
          (one.account < two.account ? -1 : 1),
      );
  }
  async #lookAtPeople(asked: ReadonlySet<Uuid>): Promise<void> {
    const today = await this.#today();
    const left = this.#leftOf(today);
    const all = this.#dueOf(await this.#people()).filter(({ account }) => !asked.has(account));
    const pairs = all.filter(({ isPair }) => isPair).slice(0, left.pairs);
    const members = ofGroups(
      all.filter(({ isPair }) => !isPair),
      left.members,
    );
    const due = [...pairs, ...members];
    if (due.length === 0) return;
    await this.#kept.move((move) => {
      move.put('notes', TODAY, '', 0, {
        ...today,
        pairs: today.pairs + pairs.length,
        members: today.members + members.length,
      } satisfies Today);
      return Promise.resolve();
    });
    const confirmed = new Set<Uuid>();
    for (const isPair of [true, false]) {
      const { peoplePerRequest } = PROTECTED_LIMITS;
      const part = due.filter((one) => one.isPair === isPair).map(({ account }) => account);
      for (let at = 0; at < part.length; at += peoplePerRequest) {
        const some = part.slice(at, at + peoplePerRequest);
        // A request that failed has confirmed nobody. Each of them is asked for alone then.
        const said = await this.#ask(some, isPair).catch((error: unknown) => {
          if (!(error instanceof PostError)) throw error;
          return new Map<Uuid, Open['of']>();
        });
        for (const [account, of] of said) if (of.length === 0) confirmed.add(account);
      }
    }
    // Behind the list for now, or its name given up: then the account may be closed.
    for (const { account, isPair } of due.slice(0, CLIENT_PACE.logAloneAtOnce)) {
      if (!isPair || !confirmed.has(account)) continue;
      const { log } = await this.#core.lists.contact(account, this.#now());
      if (log !== null && log.says !== 'agrees') await this.#goesOn(account);
    }
    const doubtful = due.filter(({ account }) => !confirmed.has(account));
    await this.#askAlone(doubtful.slice(0, CLIENT_PACE.logAloneAtOnce));
    if (doubtful.length > 0 && this.#heard.size === 0) await this.#answers();
  }

  async #open(): Promise<Open[]> {
    return (await this.#kept.list('notes', OPEN)).map(({ value }) => value as Open);
  }
  /** One request. What of each person was not confirmed by it; whoever is not in the answer is not in this. */
  async #ask(accounts: readonly Uuid[], withHandles: boolean): Promise<Map<Uuid, Open['of']>> {
    const before = await this.#open();
    this.#heard.clear();
    const said = new Map<Uuid, Open['of']>();
    for (const [account, checked] of await this.#lists.check(accounts, withHandles)) {
      const list = checked.isListProved ? [] : (['list'] as const);
      said.set(account, [
        ...list,
        ...(checked.isHandleProved === false ? (['handle'] as const) : []),
      ]);
    }
    const isConfirmed = ({ account }: Open): boolean => said.get(account)?.length === 0;
    for (const one of before.filter(isConfirmed)) await this.#putOpen(one.account, null);
    for (const [account, of] of said) if (of.length === 0) await this.#takeBackExcuse(account);
    await this.#countOpen(before.filter((one) => !isConfirmed(one)));
    return said;
  }
  #putOpen(account: Uuid, of: Open['of'] | null): Promise<void> {
    return this.#kept.move((move) => {
      move.put('notes', openKey(account), OPEN, 0, of === null ? null : { account, of });
      return Promise.resolve();
    });
  }
  /** Each was asked before the log last confirmed something. About another name that is an answer to it. */
  async #countOpen(open: readonly Open[]): Promise<void> {
    for (const { account, of } of open) {
      if (![...this.#heard].some((one) => one !== account)) continue;
      await this.#kept.move(async (move) => {
        for (const what of of) move.took(await this.#core.log.missed(account, what, this.#now()));
        await this.#lists.standAgain(move, account);
        move.put('notes', openKey(account), OPEN, 0, null);
      });
    }
  }
  /**
   * Silence about one name alone is none of the log. Each is asked for by itself, and what does not come stays
   * open until the log confirms something else. "Too many" and a slow log are silent for everybody: whatever comes in
   * place of an answer leaves the question open, and the own name is asked for right after it.
   */
  async #askAlone(doubtful: readonly Due[]): Promise<void> {
    for (const { account, isPair } of doubtful) {
      let of: Open['of'] | undefined;
      try {
        of = (await this.#ask([account], isPair)).get(account);
      } catch (error) {
        if (!(error instanceof PostError)) throw error;
        await this.#noteInVain(account);
        await this.#putOpen(account, ['list']);
        if (!(await this.#answers())) return;
        continue;
      }
      if (of === undefined) await this.#noteInVain(account);
      // Blocked, closed or suspended: then the chat has ended as well, and nobody waits for that list.
      if (of?.length !== 0) {
        const goesOn = await this.#goesOn(account);
        of ??= goesOn ? ['list'] : [];
      }
      if (of.length > 0) await this.#putOpen(account, of);
    }
    if (doubtful.length > 0 && (await this.#open()).length > 0) await this.#answers();
  }
  #noteInVain(account: Uuid): Promise<void> {
    return this.#kept.move((move) => noteInVain(move, account, this.#now()));
  }
  #chatsWith(account: Uuid): ChatRow[] {
    return [...this.#kept.chats.values()].filter(
      ({ kind, people, isNew }) => kind !== 'own' && !isNew && people.includes(account),
    );
  }
  /** The account is closed, by the server's word, and nobody has written there or wants to. */
  async #isOverWith(account: Uuid): Promise<boolean> {
    const rows = this.#chatsWith(account);
    const pairs = rows.filter(({ kind }) => kind === 'dm');
    if (!pairs.some(({ isGone }) => isGone === true)) return false;
    for (const row of pairs) {
      if (await hasTextWaiting(this.#kept, row)) return false;
    }
    const excuse = await this.#excuseOf(account);
    return excuse === null || !(excuse.isMoved || excuse.wentOn);
  }
  async #excuseOf(account: Uuid): Promise<(Excuse & { isMoved: boolean }) | null> {
    const excuse = (await this.#kept.get('notes', excuseKey(account))) as Excuse | null;
    if (excuse === null) return null;
    const isMoved = this.#chatsWith(account).some(
      ({ chat, status }) => (status?.place ?? 0) > (excuse.places[chat] ?? 0),
    );
    return { ...excuse, isMoved };
  }
  /** False: the chats stand still since the server gave its reason, or it has given it now. */
  async #isExcuseOver(account: Uuid): Promise<boolean> {
    const before = await this.#excuseOf(account);
    const isMoved = before?.isMoved === true;
    const places = Object.fromEntries(
      this.#chatsWith(account).map(({ chat, status }) => [chat, status?.place ?? 0]),
    );
    const wentOn = isMoved || before?.wentOn === true;
    // The next time it is as good as now: whoever was suspended twice, and wrote in between, is no lie.
    await this.#kept.move((move) => {
      move.put('notes', excuseKey(account), '', 0, { places, wentOn } satisfies Excuse);
      return Promise.resolve();
    });
    return isMoved;
  }
  async #takeBackExcuse(account: Uuid): Promise<void> {
    if ((await this.#kept.get('notes', excuseKey(account))) === null) return;
    const { log } = await this.#core.lists.contact(account, this.#now());
    if (log?.says !== 'agrees') return;
    await this.#kept.move((move) => {
      move.put('notes', excuseKey(account), '', 0, null);
      return Promise.resolve();
    });
  }
  /** Whether the server still has a chat with this person, by its own word. It also says whose account is closed. */
  async #goesOn(account: Uuid): Promise<boolean> {
    for (const { chat, kind } of this.#chatsWith(account)) {
      try {
        const news = await this.#post.people(chat, 0);
        const person = news?.people.find((one) => one.account === account);
        const isGone = person?.stopped === 'closed';
        if (kind === 'dm' && (this.#kept.chats.get(chat)?.isGone ?? false) !== isGone) {
          await this.#kept.move((move) => {
            move.changeChat(chat, { isGone });
            return Promise.resolve();
          });
        }
        if (person?.stopped === null) return true;
      } catch (error) {
        // Whatever it is that it does not say, it is no word that the chat goes on.
        if (!(error instanceof PostError)) throw error;
      }
    }
    return this.#isExcuseOver(account);
  }
  /** Whether it gives a proof that holds for the own name, which the server always shows to its person. */
  async #answers(): Promise<boolean> {
    const open = await this.#open();
    const proof = await this.#lists.ownProof();
    this.#isSilent = proof === null || !(await this.#holds(proof));
    await this.#noteSilence();
    if (this.#isSilent) return false;
    this.#heard.add(this.#core.device.account);
    await this.#countOpen(open);
    return true;
  }
  async #noteSilence(): Promise<void> {
    const now = this.#now();
    const before = (await this.#kept.get('notes', SILENCE)) as Silence | null;
    if (before === null && !this.#isSilent) return;
    // An application that was closed for days has not asked in all that time.
    const isOne = before !== null && !isOver(before.last, DAY, now);
    const is: Silence = isOne ? { ...before, last: now } : { since: now, last: now };
    await this.#kept.move((move) => {
      move.put('notes', SILENCE, '', 0, this.#isSilent ? is : null);
      return Promise.resolve();
    });
  }
  async #holds(proof: LogProof): Promise<boolean> {
    const name: LogName = { type: 'account', account: this.#core.device.account };
    try {
      await this.#kept.move(async (move) =>
        move.took(await this.#core.log.lookup(name, proof, this.#now())),
      );
      return true;
    } catch (error) {
      if (error instanceof ProtectedError) return false;
      throw error;
    }
  }

  // ------------------------------------------------------------------------------------------ own name

  #ownPause(look: OwnLook | null): number {
    if (look === null) return 0;
    return look.result === null
      ? PROTECTED_LIMITS.logMissApartSeconds
      : PROTECTED_LIMITS.ownLogCheckSeconds;
  }
  async #lookAtOwn(): Promise<void> {
    const now = this.#now();
    const before = (await this.#kept.get('notes', OWN)) as OwnLook | null;
    if (before !== null && !isOver(before.at, this.#ownPause(before), now)) return;
    const look = await this.#askForOwn(before, true);
    await this.#kept.move((move) => {
      move.put('notes', OWN, '', 0, look);
      return Promise.resolve();
    });
    this.own = look.result;
  }
  async #askForOwn(before: OwnLook | null, mayAskAgain: boolean): Promise<OwnLook> {
    const at = this.#now();
    const { account } = this.#core.device;
    const ofAccount: LogName = { type: 'account', account };
    const names = await namesOf(this.#kept, account);
    const handle = names === null ? null : plainHandle(names.now.handle);
    const ofHandle: LogName | null = handle === null ? null : { type: 'handle', handle };
    const known = {
      account: await this.#core.log.checked(ofAccount),
      handle: ofHandle === null ? null : await this.#core.log.checked(ofHandle),
    };
    const nothing = { at, result: before?.result ?? null, missingSince: null };
    /** The name is in no log yet, or is kept back. That is so for a minute, and not for days while the log goes on. */
    const missing = async (): Promise<OwnLook> => {
      if (!(await this.#isStateOfNow()) && !(await this.#answers())) return nothing;
      const since = before?.missingSince ?? at;
      const isLong = isOver(since, PROTECTED_LIMITS.ownEntryInLogSeconds, at) && since <= at;
      const result = isLong ? 'not_there_yet' : nothing.result;
      return { at, result, missingSince: Math.min(since, at) };
    };
    let given: Awaited<ReturnType<Post['ownInLog']>>;
    try {
      given = await this.#post.ownInLog(known);
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      return missing();
    }
    const check = (name: LogName, proof: LogProof) =>
      this.#kept.move(async (move) =>
        move.took(await this.#core.log.own(name, proof, this.#now())),
      );
    let result: OwnLogCheck['result'];
    try {
      const { values, ...said } = await check(ofAccount, given.account);
      result = said.result;
      await this.#noteBefore(values);
    } catch (error) {
      if (!(error instanceof ProtectedError)) throw error;
      if (error.code === 'log_proof_invalid') return missing();
      if (error.code !== 'list_older') return nothing;
      // An old state says it as well. Else the log has an entry of the own list that is not known here.
      if (!(await this.#holds(given.account))) return nothing;
      result = 'foreign_entry';
    }
    // Another device of this person may have begun anew, or have changed the list, a moment ago.
    if (result === 'foreign_entry' && mayAskAgain) {
      const was = await this.#core.lists.own(this.#now());
      await this.#readOwnList();
      const is = await this.#core.lists.own(this.#now());
      // The core looks at each entry of the log once. With the same list a second look would pass over this one.
      const isSame = was?.identity === is?.identity && was?.number === is?.number;
      if (!isSame) return this.#askForOwn(before, false);
    }
    if (result === 'fine' && ofHandle !== null && given.handle !== null) {
      try {
        ({ result } = await check(ofHandle, given.handle));
      } catch (error) {
        // It was changed a moment ago, and the screen has shown the one before last.
        if (!(error instanceof ProtectedError)) throw error;
      }
    }
    return { at, result, missingSince: null };
  }

  /**
   * The server said that this account had no list, and this device made the first one. The log never forgets, so it
   * says whether that was true. Nothing was deleted by it.
   */
  async #noteBefore(values: OwnLogCheck['values']): Promise<void> {
    if ((await this.#kept.get('notes', BEGUN)) === null) return;
    const now = this.#now();
    const own = await this.#core.lists.own(now);
    // A name that was given up had one before, and the log gives nothing from before that. Nor does it ever give more
    // than so many, and an account of today does not have them.
    const isOther = ({ value }: (typeof values)[number]): boolean =>
      value?.type !== 'account' || value.identity !== own?.identity;
    const hadOne = values.some(isOther) || values.length >= PROTECTED_LIMITS.logHistoryEntries;
    await this.#kept.move((move) => {
      move.put('notes', BEGUN, '', 0, null);
      if (hadOne) move.put('notes', HAD_LIST, '', 0, now);
      return Promise.resolve();
    });
    if (hadOne) this.hadListAt = now;
  }

  // ------------------------------------------------------------------------------------ what others saw

  async #words(): Promise<Word[]> {
    return (await this.#kept.list('notes', WORDS)).map(({ value }) => value as Word);
  }
  /** The newest state, when the log signed it and that is not long ago. */
  async #isStateOfNow(): Promise<boolean> {
    try {
      const newest = await this.#post.logState(null);
      await this.#kept.move(async (move) => move.took(await this.#core.log.settle(newest)));
      return Math.abs(this.#now() - newest.time) <= PROTECTED_LIMITS.logStateFreshSeconds;
    } catch (error) {
      if (error instanceof PostError || error instanceof ProtectedError) return false;
      throw error;
    }
  }
  /**
   * The states that texts named and this device never saw. Most often the other one only asked the log at another
   * minute, so they go together and a few times a day.
   */
  async #settleNamed(): Promise<void> {
    const now = this.#now();
    const named = await this.#core.log.unsettled();
    const words = await this.#words();
    if (named.length === 0 && words.every(({ isForGood }) => isForGood)) return;
    const last = ((await this.#kept.get('notes', NAMED_AT)) as UnixSeconds | null) ?? 0;
    if (!isOver(last, CLIENT_PACE.logNamedSeconds, now)) return;
    await this.#kept.move((move) => {
      move.put('notes', NAMED_AT, '', 0, now);
      return Promise.resolve();
    });
    const oldest = named.toSorted((one, two) => one.since - two.since);
    const epochs = [...new Set(oldest.map(({ state }) => state.epoch))];
    const missing: number[] = [];
    for (const epoch of epochs.slice(0, CLIENT_PACE.logNamedAtOnce)) {
      const isOfIt = ({ state }: NamedLogState): boolean => state.epoch === epoch;
      try {
        const state = await this.#post.logState(epoch);
        if (state.state.epoch !== epoch) throw new ServerFault();
        await this.#kept.move(async (move) => {
          const { split } = move.took(await this.#core.log.settle(state));
          for (const one of split) await this.#isOther(move, one, true);
        });
      } catch (error) {
        if (error instanceof ProtectedError && error.code === 'log_split') {
          await this.#kept.move(async (move) => {
            for (const one of named.filter(isOfIt)) await this.#isOther(move, one, true);
          });
        } else if (error instanceof PostError) missing.push(epoch);
        else throw error;
      }
    }
    const isThere = missing.length > 0 && (await this.#isStateOfNow());
    for (const one of named) {
      if (isThere && missing.includes(one.state.epoch)) await this.#notSettled(one);
    }
    await this.#takeBack();
  }
  async #namedDue(): Promise<UnixSeconds | null> {
    if ((await this.#core.log.unsettled()).length === 0) return null;
    const last = ((await this.#kept.get('notes', NAMED_AT)) as UnixSeconds | null) ?? 0;
    return Math.min(last, this.#now()) + CLIENT_PACE.logNamedSeconds;
  }
  /** The same narrow count as for a name: a day, and three times some hours apart. */
  async #notSettled(named: NamedLogState): Promise<void> {
    const now = this.#now();
    const { logMisses, logMissApartSeconds, namedStateSeconds } = PROTECTED_LIMITS;
    await this.#kept.move(async (move) => {
      const { chat, account } = named;
      const before = (await move.get('notes', wordKey(chat, account))) as Word | null;
      if (before?.isOther === true) return;
      const first = { chat, account, since: now, count: 1, countedAt: now };
      const isNew = before === null || before.countedAt > now;
      const isCounted = !isNew && now - before.countedAt >= logMissApartSeconds;
      const word = isNew
        ? first
        : isCounted
          ? { ...before, count: before.count + 1, countedAt: now }
          : before;
      const isOther = word.count >= logMisses && now - word.since >= namedStateSeconds;
      if (isOther) await this.#isOther(move, named, false);
      else this.#putWord(move, { ...word, isOther: false, isForGood: false });
    });
  }
  #putWord(move: Move, word: Word): void {
    move.put('notes', wordKey(word.chat, word.account), WORDS, 0, word);
  }
  /** This person's device goes by another log. A chat of two stops for it; a group goes on. */
  async #isOther(
    move: Move,
    { chat, account }: Pick<NamedLogState, 'chat' | 'account'>,
    isForGood: boolean,
  ): Promise<void> {
    const now = this.#now();
    const before = (await move.get('notes', wordKey(chat, account))) as Word | null;
    const word = before ?? { chat, account, since: now, count: 1, countedAt: now };
    const isKept = isForGood || before?.isForGood === true;
    this.#putWord(move, { ...word, isOther: true, isForGood: isKept });
    const row = move.chat(chat);
    if (row?.kind === 'dm' && row.trouble === null) {
      move.changeChat(chat, { trouble: 'other_log' });
    }
  }
  /** What was waited for is settled, and nothing was wrong with it. */
  async #takeBack(): Promise<void> {
    const named = await this.#core.log.unsettled();
    for (const word of await this.#words()) {
      const isOpen = named.some(
        ({ chat, account }) => chat === word.chat && account === word.account,
      );
      if (isOpen || word.isForGood) continue;
      await this.#kept.move((move) => {
        move.put('notes', wordKey(word.chat, word.account), WORDS, 0, null);
        const row = move.chat(word.chat);
        if (row?.kind === 'dm' && row.trouble === 'other_log') {
          move.changeChat(word.chat, { trouble: null } satisfies Partial<ChatRow>);
        }
        return Promise.resolve();
      });
    }
  }
}
