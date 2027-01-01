import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ChatBinding,
  Hash,
  ChatBrief,
  ChatStatus,
  Comparison,
  CopyKeys,
  DevicePackage,
  DeviceRef,
  LinkRequestView,
  ListView,
  OpenCore,
  OpenedText,
  PasskeySecret,
  PreparedChange,
  ProtectedContent,
  ProtectedCore,
  RosterMember,
  SealedPasskey,
  SealedText,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { Archive } from './archive.ts';
import type { ArchiveView } from './archive.ts';
import { DeviceSetup } from './devices.ts';
import { Errands, putErrand } from './errands.ts';
import type { Errand } from './errands.ts';
import { stepAfter } from './errors.ts';
import type { Step } from './errors.ts';
import { isShown, maySend, namesBefore, readOwnWord } from './content.ts';
import { Kept, neverOpened } from './kept.ts';
import type { Move } from './kept.ts';
import { requestOf } from './link-code.ts';
import { Lists } from './lists.ts';
import { LiveCore } from './live-core.ts';
import { LOG_KEYS } from './log-keys.ts';
import { AskedError } from './one-of-many.ts';
import { CLIENT_PACE } from './pace.ts';
import { PAUSES, PostError, ServerFault, TOO_OLD, isWaitAfterReturn, stopsAll } from './post.ts';
import { Rests, inParts, pauseUntil } from './rests.ts';
import type { Failing, InParts, Rest } from './rests.ts';
import type { Arrived, ChatNews, OutgoingChange, OutgoingText, Post } from './post.ts';
import { Reader, REMOVED } from './reading.ts';
import type { Halt } from './reading.ts';
import { unanswered, unsureAfterEnd, unsureAfterLoss } from './unsure.ts';
import {
  isOnScreen,
  UNPLACED,
  isAsked,
  isInvited,
  isDeclined,
  isPair,
  isSameEnvelope,
  isSamePending,
  isStill,
  keyOfNote,
  markOf,
  newChat,
  onScreen,
  withMark,
  writtenForIn,
} from './rows.ts';
import type {
  ChatOnScreen,
  ChatRow,
  LineStand,
  NoteRow,
  OutgoingRow,
  RemovedText,
  TextRow,
  WaitReason,
  WrittenFor,
} from './rows.ts';
import { StoreError } from './store.ts';
import type { DeviceStore } from './store.ts';
import { coreSealer, sealedStore } from './store-sealed.ts';
import { Touch, holdSecret } from './touch.ts';
import type { PasskeyCheck } from './touch.ts';

export type EngineHost = {
  openCore: OpenCore;
  store: DeviceStore;
  /** The way to the server, for the device the core names. */
  openPost: (device: () => DeviceRef) => Post;
  now: () => UnixSeconds;
  /** Calls once after so many seconds; the answer takes it back. */
  later: (seconds: number, work: () => void) => () => void;
  newId: () => Uuid;
  /** The id of a message that is made now: a version 7 one. The server takes no other. */
  newMessageId: () => Uuid;
  /** An error nobody has thought of. Its words may hold what a person wrote: they go into no log. */
  onUnforeseen: (error: unknown) => void;
  /** "iPhone" or "Chrome on Mac": what the person's other devices call this one. 60 letters at most. */
  deviceName: string;
};
export type EngineNews =
  /** Something of these chats was stored. */
  | { type: 'chats'; chats: readonly Uuid[] }
  /** What `devices` answers has changed, or `returned` of this device. */
  | { type: 'devices' }
  /** What `copy` answers has changed. */
  | { type: 'copy' }
  /** How the last round with the server ended. */
  | { type: 'state'; state: EngineState };
export type EngineState =
  | 'ready'
  /** No answer: it is tried again by itself. */
  | 'offline'
  /** Nothing can be stored on this device. */
  | 'full'
  /** The system's store of keys is locked. */
  | 'locked'
  /** This device's keys lost their place, or it is on no list any more. */
  | 'device'
  /** Something nobody has thought of, or a no of the server to it all. It is tried again by itself. */
  | 'failed';
/** A definite no of the server: what was asked, without any id of it, and the server's own code. */
export type Refusal = { chat: Uuid | null; route: string | null; reason: string | null };

/** What the server says of a chat and this device does not take over. */
export type SetAside =
  /** It stands under a conversation that belongs to a chat with somebody else. */
  | 'conversation_taken'
  /** It was under another conversation before, and stays there. */
  | 'conversation_moved'
  /** Another chat has followed the one with this id, and it is with somebody else. */
  | 'id_used_before'
  /** Its group is not one of the two people the server named. */
  | 'wrong_person'
  /** It was begun with older lists than the chat of these two people had gone by. */
  | 'older_lists';

type Done = 'went' | 'read_first' | 'nothing_left';
/** Nothing was begun, for something changed meanwhile: that counts as a try, and those have an end. */
const tryOf = (isBegun: boolean): Done => (isBegun ? 'went' : 'read_first');
type BlockedWord = { person: Uuid; isBlocked: boolean };
/** `waited`: what the server had not confirmed when it was asked. `words`: what was said since. */
type BlockedAsk = { waited: readonly Extract<Errand, { do: 'block' }>[]; words: BlockedWord[] };

/** Ends the work on a chat for now, with the reason its texts wait for. */
class Waits extends Error {
  readonly reason: WaitReason;
  readonly account: Uuid | null;
  /** Not to be tried before. */
  readonly afterSeconds: number | null;
  constructor(reason: WaitReason, account: Uuid | null = null, afterSeconds: number | null = null) {
    super(reason);
    this.reason = reason;
    this.account = account;
    this.afterSeconds = afterSeconds;
  }
}

/** The protected chats of one device: one instance for an account and a device, see `one-of-many.ts`. */
export class Engine {
  readonly #host: EngineHost;
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #lists: Lists;
  readonly #reader: Reader;
  readonly #devices: DeviceSetup;
  readonly #errands: Errands;
  readonly #archive: Archive;
  readonly #touch: Touch;
  /** The sealed copy is brought up to date, beside the rounds. */
  #copying: Promise<void> | null = null;
  #toldOfOwn: { devices: string; copy: string } | null = null;
  #cancelCopy: (() => void) | null = null;
  readonly #onNews: (news: EngineNews) => void;
  /** Work on one chat never overlaps. */
  readonly #turns = new Map<Uuid, Promise<unknown>>();
  /** When this person last opened a chat, or came to the application. */
  #lookedAt: UnixSeconds = 0;
  /** Who had no device, and when they were last looked for. */
  readonly #lookedFor = new Map<Uuid, UnixSeconds>();
  readonly #heads = new Map<Uuid, number>();
  /**
   * The same of a chat that was deleted before it opened here: only what was named since the question that is to
   * tell where it truly ends.
   */
  readonly #headsSince = new Map<Uuid, number>();
  /** Chats this very application cannot read any further. The next one that is opened tries again. */
  readonly #needUpdate = new Set<Uuid>();
  readonly #heardOf = new Set<Uuid>();
  #isListening = false;
  readonly #noRenewalBefore = new Map<Uuid, UnixSeconds>();
  #round: Promise<void> | null = null;
  /** Strangers are being taken in, beside the rounds. */
  #meeting: Promise<void> | null = null;
  #onRoundWanted: (() => void) | null = null;
  #isRoundWanted = false;
  #failures = 0;
  /** Chats on which the server failed one after the other. */
  #faultsInARow = 0;
  /** The last list of the chats came. What fails since then is not the server as a whole. */
  #isWell = false;
  /** Nothing came of a round for want of the server or the network, and no answer has come since. */
  #wasAway = false;
  #cancelRetry: (() => void) | null = null;
  #retryAt: UnixSeconds = 0;
  #cancelReport: (() => void) | null = null;
  #cancelAsk: (() => void) | null = null;
  /** When chats of strangers were taken in last. */
  #strangers: UnixSeconds[] = [];
  /** Until when the server lets nobody but a device that has just come back change the list. */
  #changesFrom: UnixSeconds | null = null;
  #isClosed = false;
  /** Where this device stands on the own list: the first one writes the copy, most often. */
  #devicePlace = 0;
  #state: EngineState = 'ready';
  #told = 'false/false';
  /** For tests and for whoever looks for a fault. No screen shows it: a text has its own word. */
  lastRefusal: Refusal | null = null;
  /** For tests and for whoever looks for a fault, as well. */
  readonly setAside = new Map<Uuid, SetAside>();
  /** Chats on which the server fails: see `Rests`. */
  readonly rests: Rests;
  /** Chats the server did not know for one question, and named again when another one was to follow. */
  readonly #stands = new Set<Uuid>();
  /** Chats that are over, after which one was begun a second time. */
  readonly #begunElsewhere = new Set<Uuid>();
  /** What this person has said of blocking since the server was asked whom they have blocked. */
  readonly #blockedAsks = new Map<Uuid, BlockedAsk>();
  /** What was said about anybody since a press on "Block" or "Unblock" elsewhere in the application. */
  readonly #blockPresses = new Map<Uuid, BlockedWord[]>();
  /** Chats of two the server did not name when it was asked last. */
  #unnamed: ReadonlySet<Uuid> = new Set();

  static async open(
    host: EngineHost,
    input: {
      account: Uuid;
      deviceClass: 'ios' | 'android' | 'web';
      /**
       * True only where this very page has just made the account. Else a device begins no list by itself when the
       * server says that there is none: nobody can check that, and the person decides.
       */
      mayBegin: boolean;
      onNews: (news: EngineNews) => void;
    },
  ): Promise<Engine> {
    const live = await LiveCore.open(host.openCore, async () => {
      const records = await host.store.list('core', '');
      return {
        account: input.account,
        deviceClass: input.deviceClass,
        // Records nobody will read again need no key that is kept.
        keep: host.store.lasts ? 'trusted' : 'session',
        records: records.map(({ key, bytes }) => ({ key, value: bytes })),
        log: LOG_KEYS,
      };
    });
    const { core } = live;
    const store = host.store.isSealed ? host.store : sealedStore(host.store, coreSealer(core));
    const kept = new Kept(core, store, host.now);
    kept.onBroken = () => live.renew();
    await kept.begin();
    const engine = new Engine(host, core, kept, input);
    const rests = (await kept.list('notes', RESTS)).map(({ value }) => value as Rest);
    engine.rests.begin(
      rests.filter(({ what, chat }) => what !== 'waiting' || kept.chats.has(chat)),
    );
    await engine.#fromTooOld();
    await engine.#archive.begin();
    return engine;
  }
  /** Versions before took it for a no to the text that the server wanted a newer one, and asked the person. */
  async #fromTooOld(): Promise<void> {
    for (const { chat, hasOutgoing } of this.#kept.chats.values()) {
      if (!hasOutgoing) continue;
      const isLeft = (row: OutgoingRow) => row.state === 'refused' && row.refusal === TOO_OLD;
      if (!(await this.#kept.outgoing(chat)).some(isLeft)) continue;
      await this.#kept.move(async (move) => {
        for (const row of (await this.#kept.outgoing(chat)).filter(isLeft)) {
          move.putOutgoing({ ...row, state: 'not_sent', refusal: null });
        }
        move.changeChat(chat, { refusals: null });
      });
    }
  }

  private constructor(
    host: EngineHost,
    core: ProtectedCore,
    kept: Kept,
    { onNews, mayBegin }: { onNews: (news: EngineNews) => void; mayBegin: boolean },
  ) {
    const { now } = host;
    const post = host.openPost(() => core.device);
    this.#host = host;
    this.#core = core;
    this.#kept = kept;
    this.#post = post;
    this.#onNews = onNews;
    this.#lists = new Lists({
      core,
      kept,
      post,
      now,
      ownMoved: async () => {
        this.#devices.doubt();
        await this.#devices.ready();
      },
      hasOtherKeys: async (move, chat) => {
        // A word for the keys of before could not go while the others were named.
        if (move.chat(chat)?.isOver === false) await this.#sayAgain(move, chat);
      },
    });
    this.#reader = new Reader({
      core,
      kept,
      now,
      ownNote: (move, text) => this.#ownWord(move, text),
    });
    this.#devices = new DeviceSetup({
      ...{ core, kept, store: host.store, post, now, mayBegin },
      newId: host.newId,
      cameBack: (move) => {
        this.#archive.cameBack(move);
      },
    });
    this.rests = new Rests(
      now,
      (chat) => chat !== core.device.account && isStranger(kept.chats.get(chat)),
      (chat) => {
        const row = kept.chats.get(chat);
        return row !== undefined && row.kind !== 'own' && row.hasOutgoing;
      },
    );
    kept.isNotOpened = (chat) => this.rests.isSaid(chat);
    kept.whyOf = (chat) => this.rests.whyOf(chat);
    this.#errands = new Errands(kept, post, this.rests);
    this.#touch = new Touch({
      ...{ recovery: core.recovery, now },
      check: (held) => this.#archive.check(held),
    });
    this.#archive = new Archive({
      ...{ core, kept, post, now },
      newId: host.newId,
      names: () => this.#deviceNames(),
      onDue: () => {
        this.#copyLater();
      },
      readOwnList: async () => {
        this.#devices.doubt();
        await this.#devices.ready();
      },
    });
    kept.onStored = (chats) => {
      onNews({ type: 'chats', chats });
    };
  }

  get core(): ProtectedCore {
    return this.#core;
  }
  get kept(): Kept {
    return this.#kept;
  }
  get device(): Pick<
    DeviceSetup,
    | 'state'
    | 'hasOthers'
    | 'hasNoList'
    | 'hasReader'
    | 'hasPasskey'
    | 'hasCodeFailed'
    | 'listEntries'
    | 'isClockWrong'
    | 'isListForged'
    | 'listChangedAt'
    | 'freshFrom'
    | 'wantsSignIn'
  > & { changesFrom: UnixSeconds | null } {
    const { state, hasOthers, hasReader, hasPasskey, hasCodeFailed } = this.#devices;
    const { listEntries, isClockWrong, isListForged, listChangedAt } = this.#devices;
    const { freshFrom, wantsSignIn, hasNoList } = this.#devices;
    const link = { state, hasOthers, hasReader, hasPasskey, hasCodeFailed };
    const list = { listEntries, isClockWrong, isListForged, listChangedAt };
    const changesFrom = (this.#changesFrom ?? 0) > this.now() ? this.#changesFrom : null;
    return { ...link, ...list, hasNoList, freshFrom, wantsSignIn, changesFrom };
  }
  now(): UnixSeconds {
    return this.#host.now();
  }
  get state(): EngineState {
    return this.#state;
  }

  /** "Start fresh". What the other devices had stays theirs; chats go on with the next text of either. */
  async startFresh(): Promise<void> {
    if (this.#devices.isListForged) await this.#settleBeforeNewKeys();
    try {
      await this.#devices.startFresh();
    } catch (error) {
      // It goes by itself then.
      if (isWaitAfterReturn(error)) this.#wantRound();
      throw error;
    }
    await this.sync();
  }

  /** One that had to wait for the hour after somebody's return. */
  async #startFreshLater(): Promise<void> {
    if (!this.#devices.isFreshDue) return;
    if (this.#devices.isListForged) await this.#settleSent();
    try {
      await this.#devices.startFresh();
    } catch (error) {
      // What the person has to do for it stands in `device`.
      if (!isRefused(error) && !isWaitAfterReturn(error)) throw error;
    }
  }

  /** What is there is read, and of every text that has left it is known whether it arrived. */
  async #settleBeforeNewKeys(): Promise<void> {
    await this.sync();
    await this.#settleSent();
  }
  async #settleSent(): Promise<void> {
    for (const chat of [...this.#kept.chats.keys()]) {
      await this.#inTurn(chat, async () => {
        for (const row of await this.#kept.outgoing(chat)) {
          if (row.sealed === null) continue;
          if (await this.#post.isStored(row.message)) await this.#hasArrived(row);
          else await this.#notStored(row, { state: 'sending', refusal: null });
        }
      });
    }
  }

  /** Signing out: nothing of the chats stays on this device. The engine is closed after it. */
  async erase(): Promise<void> {
    await this.#rest();
    await this.#core.erase();
    await this.#host.store.erase();
  }
  async close(): Promise<void> {
    await this.#rest();
    await this.#core.close();
    await this.#host.store.close();
  }
  async #rest(): Promise<void> {
    this.#isClosed = true;
    this.#cancelRetry?.();
    this.#cancelReport?.();
    this.#cancelAsk?.();
    this.#cancelCopy?.();
    this.#onRoundWanted?.();
    await this.#round;
    await this.#meeting;
    await this.#copying;
    await Promise.all(this.#turns.values());
    await this.#kept.settled();
  }

  // Rounds with the server

  /** The server says that a chat has something new. It is only a hint: what counts is what is read. */
  heard(chat: Uuid, head: number): void {
    if ((this.#kept.chats.get(chat)?.status?.place ?? -1) >= head) return;
    this.#knowHead(chat, head);
    this.#heardOf.add(chat);
    this.#listen();
  }
  /** An answer may be older than a frame that came while it was on its way. */
  #knowHead(chat: Uuid, head: number): void {
    this.#heads.set(chat, Math.max(head, this.#heads.get(chat) ?? 0));
    const since = this.#headsSince.get(chat);
    if (since !== undefined) this.#headsSince.set(chat, Math.max(head, since));
  }
  #listen(): void {
    if (this.#isListening || this.#isClosed) return;
    this.#isListening = true;
    void this.#guarded(async () => {
      while (this.#heardOf.size > 0 && !this.#isClosed) {
        const chats = [...this.#heardOf];
        this.#heardOf.clear();
        // A text of this device may be on its way there: often there is nothing left to ask for then.
        for (const one of chats) await this.#turns.get(one);
        // Whoever writes often into a chat that cannot be opened makes nobody ask for it more often.
        const isUnread = (one: Uuid): boolean =>
          this.#kept.chats.get(one)?.status == null && !this.rests.isResting('reading', one);
        if (chats.some(isUnread)) void this.sync();
        await this.#fetch(chats);
        const { account } = this.#core.device;
        const rows = chats.flatMap((one) => this.#kept.chats.get(one) ?? []);
        // A newer list is to be read, or another device of this person has accepted a request.
        const isWanting = (row: ChatRow): boolean =>
          row.newestLists > row.lists || (isAsked(row) && row.last?.from === account);
        if (rows.some(isWanting)) this.#wantRound();
      }
      this.#reportLater();
    }).finally(() => {
      this.#isListening = false;
      // One may have come between the last look and here.
      if (this.#heardOf.size > 0) this.#listen();
    });
  }

  /** The person has opened this chat. What rests there is tried now, once in a while. */
  opened(of: Uuid): void {
    this.#lookedAt = this.#host.now();
    if (this.rests.wake(this.#kept.chatOf(of))) void this.sync();
  }
  /**
   * This chat is on the screen, and the application in front. When its first text waits for somebody without
   * a device, that person alone is looked for: it takes no keys, and nobody is told.
   */
  async inFront(of: Uuid): Promise<void> {
    const chat = this.#kept.chatOf(of);
    const why = this.rests.whyOf(chat);
    if (this.#state !== 'ready' || why?.reason !== 'no_protected_device') return;
    const { account } = why;
    const now = this.#host.now();
    const last = account === null ? undefined : this.#lookedFor.get(account);
    const isRecent = last !== undefined && last <= now && now - last < CLIENT_PACE.inFrontSeconds;
    if (account === null || isRecent) return;
    this.#lookedFor.set(account, now);
    try {
      if ((await this.#lists.meet(account)) === null) return;
    } catch (error) {
      // The next round asks as well, and says what is wrong.
      if (error instanceof PostError) return;
      throw error;
    }
    this.#waitsNoMore(chat);
    await this.sync();
  }
  /**
   * The same as a round of its own accord: the person has opened the application or has come back to it,
   * or there is a connection again.
   */
  look(): Promise<void> {
    this.#lookedAt = this.#host.now();
    this.rests.look();
    return this.sync();
  }
  /** Reads what is new and sends what waits. Asked for while one runs, another follows it. */
  sync(): Promise<void> {
    if (this.#isClosed) return Promise.resolve();
    if (this.#round !== null) {
      this.#isRoundWanted = true;
      this.#onRoundWanted?.();
      return this.#round;
    }
    this.#cancelRetry?.();
    this.#cancelRetry = null;
    this.#round = (async () => {
      do {
        this.#isRoundWanted = false;
        await this.#guarded(() => this.#oneRound());
      } while (this.#wantsRound());
      this.#round = null;
    })();
    return this.#round;
  }
  #wantRound(): void {
    if (this.#round !== null) {
      this.#isRoundWanted = true;
      this.#onRoundWanted?.();
    } else this.#roundIn(CLIENT_PACE.retrySeconds[0]);
  }
  #wantsRound(): boolean {
    return this.#isRoundWanted && !this.#isClosed;
  }

  async #oneRound(): Promise<void> {
    let isReady = await this.#devices.ready();
    if (this.#devices.isFreshDue) {
      await this.#startFreshLater();
      isReady = await this.#devices.ready();
    }
    const { freshFrom } = this.#devices;
    if (freshFrom !== null) this.#roundIn(Math.max(1, freshFrom - this.now()));
    if (!isReady) {
      this.#askForAnswer();
      // What a server says once is not the last word: it may name the own list again.
      if (this.#devices.state === 'replaced') this.#roundIn(CLIENT_PACE.ownListAgainSeconds);
      return;
    }
    // Before anybody's list is asked for.
    await this.#archive.recall();
    const { account } = this.#core.device;
    await this.#byItself('own_step', this.#own ?? account, async () => {
      await this.#notingTheHour(() => this.#settleOwnStep());
      await this.#removeWanted();
    });
    const begun = this.#host.now();
    // A no to one question does not keep the texts of the others waiting.
    const refusals: PostError[] = [];
    const unlessRefused = async (work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        if (!(error instanceof PostError) || stopsAll(error)) throw error;
        refusals.push(error);
      }
    };
    let news: readonly ChatNews[] = [];
    // One that is begun while the list is on its way is not missing in it.
    const before = [...this.#kept.chats.values()].flatMap((row) => (row.isNew ? [] : [row.chat]));
    const places = new Map(
      [...this.#kept.chats.values()].map((row) => [row.chat, row.status?.place]),
    );
    await unlessRefused(async () => {
      try {
        const { chats: all, broken, isWhole, hasMoreRequests } = await this.#post.chats();
        this.#isWell = true;
        // They are tried in this very round.
        this.#isAnswered();
        for (const one of all) {
          const { chat, head } = one;
          this.rests.went('row', chat);
          const isAllThere = head >= (places.get(chat) ?? 0) && !this.#hasPassed(one);
          if (isAllThere && this.rests.went('missing', chat)) this.#noteRest('missing', chat, null);
        }
        for (const chat of broken) this.rests.failed('row', chat);
        const there = new Set([...all.map(({ chat }) => chat), ...broken]);
        const isUnnamed = (row: ChatRow): boolean =>
          hasMoreRequests && (isAsked(row) || row.isRequest);
        const gone = before.filter((chat) => {
          const row = this.#kept.chats.get(chat);
          return isWhole && row?.kind === 'dm' && !there.has(chat) && !isUnnamed(row);
        });
        this.#unnamed = new Set(gone);
        await this.#takeBack(all.filter(({ chat }) => this.#unnamed.has(this.#kept.chatOf(chat))));
        news = all;
      } catch (error) {
        if (!(error instanceof ServerFault)) throw error;
        this.#isWell = false;
        this.#wasAway = true;
        refusals.push(error);
      }
    });
    for (const one of news) {
      if (!this.#isRenamed(one) && !this.#isUnled(one)) continue;
      // While its turn is waited for, the chat with the one it was named for may follow it.
      await this.#inTurn(one.chat, async () => {
        if (!(await this.#unlead(one))) {
          await this.#notTheirs(one.chat, () => this.#isRenamed(one));
        }
      });
    }
    await this.#kept.move(async (move) => {
      for (const one of news) {
        if (!this.#isHeard(one)) continue;
        await this.#hear(move, one);
        await this.#isForeign(move, one);
      }
    });
    news = news.filter((one) => this.#isHeard(one));
    for (const { chat, head } of news) this.#knowHead(chat, head);
    for (const one of news) {
      const { chat, head } = one;
      if (head >= (places.get(chat) ?? 0) && !this.#hasPassed(one)) continue;
      await this.#byItself('lost', chat, () => this.#inTurn(chat, () => this.#endsBefore(one)));
    }
    for (const { chat, isAccepted } of [...this.#kept.chats.values()]) {
      if (isAccepted) await this.#byItself('accepting', chat, () => this.#acceptedElsewhere(chat));
    }
    const invited = news.filter((one) => {
      const row = this.#kept.chats.get(one.chat);
      return isInvited(row, one) && row?.isOver !== true && !isInside(row);
    });
    const unknown = invited.filter((one) => this.#isUnknown(one.chat));
    for (const one of invited) {
      if (!unknown.includes(one)) await unlessRefused(() => this.#takeIn(one));
    }
    await this.#gather();
    if (this.#isWell) {
      await this.#leave();
      await this.#askForLost();
    }
    // Without a list of the chats the ones that are known go on all the same.
    const known = this.#isWell ? news.map(({ chat }) => chat) : [...this.#kept.chats.keys()];
    await unlessRefused(() => this.#fetch(known, !this.#isWell));
    // The group of the own devices follows their list, although nobody writes in it: one that came back with a
    // passkey waits for that.
    await this.#kept.move((move) => {
      const row = this.#own === null ? null : move.chat(this.#own);
      if (row?.status?.state === 'active' && row.newestLists > row.lists && row.trouble === null) {
        move.changeChat(row.chat, { wantsChange: true });
      }
      return Promise.resolve();
    });
    let renewals = 0;
    const work = [...this.#kept.chats.values()].map((row) => {
      const isDue = this.#isRenewalDue(row);
      if (isDue) renewals += 1;
      return { chat: row.chat, isRenewal: isDue && renewals <= CLIENT_PACE.renewalsPerRound };
    });
    // Before a text the server would refuse without it.
    await this.#errands.run((errand) => errand.do === 'accept');
    await this.#tell(work);
    await this.#errands.run();
    // Whoever is unknown comes after everybody who is known. Nothing else waits for them to end.
    if (unknown.length > 0) {
      this.#meeting ??= this.#guarded(() => this.#meet(unknown)).finally(() => {
        this.#meeting = null;
      });
    }
    if (this.#meeting !== null && !this.#isRoundWanted) {
      const wanted = new Promise<void>((resolve) => {
        this.#onRoundWanted = resolve;
      });
      await Promise.race([this.#meeting, wanted]);
      this.#onRoundWanted = null;
    }
    this.#reportLater();
    this.#copyLater();
    await this.#tellOfOwn();
    const pause = this.rests.nextAfter(begun);
    if (pause !== null) this.#roundIn(pause);
    if (this.#kept.isBroken) throw new ProtectedError('internal');
    const [refusal] = refusals;
    if (refusal !== undefined) throw refusal;
  }

  /**
   * The sealed copy is brought up to date a little after something changed, and once after each opening. No text
   * and no round waits for it.
   */
  #copyLater(): void {
    const { account } = this.#core.device;
    if (this.#isClosed || this.#copying !== null || this.#cancelCopy !== null) return;
    if (this.#devices.state !== 'active' || this.rests.isResting('copy', account)) return;
    const since = this.#archive.dueSince;
    if (since === null && this.#archive.isLooked) return;
    const place = Math.max(0, this.#devicePlace);
    const wait = CLIENT_PACE.copyAfterSeconds + place * CLIENT_PACE.copyAfterOthersSeconds;
    const left = Math.min(wait, (since ?? this.now()) + wait - this.now());
    this.#cancelCopy = this.#host.later(Math.max(0, left), () => {
      this.#cancelCopy = null;
      void this.#copy();
    });
  }
  #copy(): Promise<void> {
    const { account } = this.#core.device;
    // That it went well says nothing of the rounds: only what stops everything is told.
    const run = async (): Promise<void> => {
      if (!(await this.#devices.ready()) || this.#devices.isListForged) return;
      const own = await this.#core.lists.own(this.now());
      this.#devicePlace =
        own?.devices.findIndex(({ device }) => device === this.#core.device.device) ?? 0;
      await this.#byItself('copy', account, () => this.#archive.bringUpToDate());
    };
    this.#copying ??= run()
      .catch((error: unknown) =>
        this.#guarded(() => {
          throw error;
        }),
      )
      .then(() => this.#guarded(() => this.#tellOfOwn()))
      .finally(() => {
        this.#copying = null;
        if (this.#archive.dueSince !== null) this.#copyLater();
      });
    return this.#copying;
  }

  /** What chats have to tell the server, each in its turn. */
  #tell(all: readonly { chat: Uuid; isRenewal: boolean }[]): Promise<void> {
    return this.#each(all, ({ chat, isRenewal }) =>
      this.rests.isWaiting(chat, this.#standsOf(chat))
        ? Promise.resolve()
        : this.#byItself('writing', chat, () =>
            this.#inBothTurns(chat, () => this.#work(chat, isRenewal)),
          ),
    );
  }
  /** Takes in a few of the chats somebody unknown has begun. */
  async #meet(unknown: readonly ChatNews[]): Promise<void> {
    const taken: Uuid[] = [];
    for (const one of unknown) {
      if (this.#isClosed) return;
      if (this.rests.isResting('reading', one.chat)) continue;
      const pause = this.#pauseForStrangers();
      if (pause > 0) {
        this.#roundIn(pause);
        break;
      }
      await this.#takeIn(one);
      taken.push(one.chat);
    }
    if (taken.length === 0) return;
    // One of them may follow a chat that has ended.
    await this.#gather();
    await this.#leave();
    await this.#fetch(taken);
    await this.#tell(taken.map((chat) => ({ chat, isRenewal: false })));
    await this.#errands.run();
  }
  /** Joins a chat this device was invited to. One it does not get into rests, as any that fails. */
  #takeIn({ chat, invitedAt, period }: ChatNews): Promise<void> {
    return this.#byItself('reading', chat, () =>
      this.#inTurn(chat, async () => {
        // It may have been done while this one waited for its turn.
        if (isInside(this.#kept.chats.get(chat))) return;
        await this.#lists.read(chat);
        await this.#join(chat, invitedAt ?? 0, period);
        const { status = null, trouble = null } = this.#kept.chats.get(chat) ?? {};
        if (trouble === 'not_in' || (status === null && trouble !== null)) throw new ServerFault();
      }),
    );
  }
  /** Begun by somebody this person has no other chat with. */
  #isUnknown(chat: Uuid): boolean {
    const row = this.#kept.chats.get(chat);
    if (row === undefined || !isStranger(row)) return false;
    return ![...this.#kept.chats.values()].some(
      (one) => one.chat !== chat && isPair(one.people, row.people) && !isStranger(one),
    );
  }
  /** Seconds until another stranger's chat may be taken in; 0 counts one now. */
  #pauseForStrangers(): number {
    const now = this.#host.now();
    this.#strangers = this.#strangers.filter((at) => at > now - 60 && at <= now);
    const [first = now] = this.#strangers;
    if (this.#strangers.length >= CLIENT_PACE.strangersPerMinute) return first + 60 - now;
    this.#strangers.push(now);
    return 0;
  }

  /**
   * Work on one chat that never stops that on the others. What the server fails on, or what the core or
   * this application did not foresee, is tried again after a rest. Without a connection everything stops.
   */
  async #byItself(
    what: Failing,
    chat: Uuid,
    work: () => Promise<void>,
    isWanted = false,
  ): Promise<void> {
    if (!isWanted && this.rests.isResting(what, chat)) return;
    try {
      await work();
      if (this.rests.went(what, chat)) this.#noteRest(what, chat, null);
      this.#faultsInARow = 0;
    } catch (error) {
      const isOfAll =
        error instanceof StoreError ||
        this.#isClosed ||
        (error instanceof PostError && stopsAll(error)) ||
        (error instanceof ProtectedError &&
          ['locked', 'renew_device'].includes(stepAfter(error.code)));
      if (isOfAll) throw error;
      if (error instanceof ProtectedError) {
        if (error.code === 'internal') await this.#kept.mendIfBroken();
      } else if (!(error instanceof PostError)) this.#host.onUnforeseen(error);
      else if (error.code === 'refused') {
        this.lastRefusal = { chat, route: error.route, reason: error.reason };
      }
      if (error instanceof PostError && error.code === 'later') {
        this.#noteRest(what, chat, this.rests.putOff(what, chat, error.afterSeconds));
        this.#roundIn(this.rests.nextAfter(this.#host.now()) ?? 0);
        return;
      }
      this.#fails(what, chat);
      this.#faultsInARow += 1;
      const isIll = !this.#isWell && this.#faultsInARow > CLIENT_PACE.faultsInARow;
      if (isIll || this.#kept.isBroken) throw error;
    }
  }
  /** When nothing at all came, and the server failed too often to go on, it is not one chat's fault. */
  #isOfAll(what: Failing, came: InParts<{ chat: Uuid }, unknown>): boolean {
    const { given, alone, left } = came;
    if (given.length > 0 || alone.length === 0 || (this.#isWell && left.length === 0)) return false;
    for (const { chat } of alone) this.rests.doubted(what, chat);
    return true;
  }
  /** Noted on the disk as well: whoever opens the application anew asks no more often by it. */
  #noteRest(what: Failing, chat: Uuid, rest: Rest | null): void {
    void this.#kept
      .move((move) => {
        move.put('notes', `${RESTS}/${what}/${chat}`, RESTS, 0, rest);
        return Promise.resolve();
      })
      .catch(() => undefined);
    // What a list says of the chat may be another thing now.
    if (what === 'reading') this.#kept.onStored([chat]);
  }
  #fails(what: Failing, chat: Uuid): void {
    this.#noteRest(what, chat, this.rests.failed(what, chat));
    this.#roundIn(this.rests.nextAfter(this.#host.now()) ?? 0);
  }

  /**
   * A request this device has is none any more: the person has accepted it on another one, which says so in
   * the own group. The server's word accepts nobody.
   */
  async #acceptedElsewhere(chat: Uuid): Promise<void> {
    const isAsking = (): boolean => {
      const row = this.#kept.chats.get(chat);
      return row?.status?.state === 'request' && !row.isOver;
    };
    if (!isAsking()) return;
    await this.#inTurn(chat, () =>
      this.#kept.move(async (move) => {
        if (!isAsking()) return;
        await this.#kept.open(chat);
        const { status } = move.took(await this.#core.chats.acceptRequest(chat, this.now()));
        move.stands(chat, status);
      }),
    );
  }

  /** One that is to follow another takes over what stands there: both keep still for it. */
  async #inBothTurns(chat: Uuid, work: () => Promise<void>): Promise<void> {
    const previousOf = (): Uuid | null => this.#kept.chats.get(chat)?.previous ?? null;
    for (let isDone = false; !isDone;) {
      const previous = previousOf();
      const own = (): Promise<boolean> =>
        this.#inTurn(chat, async () => {
          // While the turns were waited for it may have begun to follow another one, or have done so.
          if (previousOf() !== previous) return false;
          await work();
          return true;
        });
      isDone = await (previous === null ? own() : this.#inTurn(previous, own));
    }
  }

  /**
   * Chats of two the server does not name any more. Another one with the same person follows them, once
   * this device is in it. The next text to somebody who asked begins another one: it was declined on
   * another device of this person, which says so in the own group. What stands here stays until then.
   */
  async #leave(): Promise<void> {
    for (const chat of this.#unnamed) {
      await this.#byItself('leaving', chat, () =>
        this.#inTurn(chat, () =>
          this.#kept.move(async (move) => {
            const row = move.chat(chat);
            // The server may have named it since, in the answer to something else.
            if (row === null || !this.#unnamed.has(chat)) return;
            const next = [...this.#kept.chats.values()].find(
              (one) =>
                one.kind === 'dm' &&
                one.chat !== chat &&
                one.status !== null &&
                !this.#unnamed.has(one.chat) &&
                isPair(row.people, one.people),
            );
            if (next !== undefined) await this.#takeOver(move, chat, next.chat);
            else if (row.waitsForYes || row.clearTo !== null) {
              move.changeChat(chat, { isOver: true });
              await this.#reader.clearDue(move, chat);
            }
          }),
        ),
      );
    }
  }
  /**
   * A chat the server names no more is hidden, for one of the two has blocked the other, or it is lost. Then
   * nobody may ever get what stands there as "sent", or hear that a text was taken back. What waits in it is
   * asked for a few times a day: of a hidden one there is an answer, and one that is lost is left out. Its
   * texts go once more, as after any other loss, and those that do not go say that they may not have been
   * read.
   */
  async #askForLost(): Promise<void> {
    for (const chat of this.#unnamed) {
      await this.#byItself('lost', chat, () =>
        this.#inTurn(chat, async () => {
          if (this.rests.isResting('missing', chat)) return;
          const row = this.#kept.chats.get(chat);
          if (!this.#isLeft(row) || !(await this.#hasDoubtful(row))) return;
          const isThere = (await this.#arrivedIn(chat, row.status?.place ?? 0)) !== undefined;
          const { missingAgainSeconds } = CLIENT_PACE;
          this.#noteRest('missing', chat, this.rests.putOff('missing', chat, missingAgainSeconds));
          if (isThere) return;
          await this.#kept.still(row, async (move, now) => {
            if (!this.#isLeft(now)) return;
            if (await this.#goAgain(move, chat)) move.changeChat(chat, { isOver: true });
            await unsureAfterLoss(move, chat);
          });
        }),
      );
    }
  }
  /**
   * The server has a chat of two, and it ends before what this device has read there: it was set back, or
   * has lost the chat and took the same beginning once more. Nobody reads now what stood behind that end,
   * and this device would never read what comes to the places it has passed. The chat goes on behind the
   * end of now, in a period of its own, and the texts go there once more.
   */
  async #endsBefore(news: ChatNews): Promise<void> {
    const { chat, head: said, invitedAt } = news;
    if (this.rests.isResting('missing', chat)) return;
    const row = this.#kept.chats.get(chat);
    const place = row?.status?.place ?? 0;
    if (row?.kind !== 'dm' || row.status == null || row.pending !== null || row.isOver) return;
    // Somebody may have begun the next period already. This device is let in where that one begins.
    const isNext = this.#hasPassed(news);
    // Else it begins one itself, and not before the person has said yes.
    if (row.waitsForYes && !isNext) return;
    // One answer may be a mistake. It is asked for in another way, and the pause is there before the
    // answer: it may never come.
    const { missingAgainSeconds, refusalsInARow } = CLIENT_PACE;
    const isEnough = this.rests.triesOf('missing', chat) >= refusalsInARow;
    const pause = isEnough ? missingAgainSeconds : null;
    this.#noteRest('missing', chat, this.rests.putOff('missing', chat, pause));
    let end = (invitedAt ?? 1) - 1;
    if (isNext) {
      if (!(await this.#isInvited(chat, end + 1))) return;
    } else {
      const { head = place } = (await this.#arrivedIn(chat, place)) ?? {};
      if (head >= place) return;
      end = Math.min(said, head);
    }
    const isDone = await this.#kept.still(row, async (move, now) => {
      if (now.status === null) return;
      await this.#kept.open(chat);
      const time = this.#host.now();
      const { status } = move.took(await this.#core.chats.skip(chat, now.status.place, true, time));
      // They stand between that end and what comes behind it, in the order they had.
      const behind = (await move.lines(chat, { after: end, before: UNPLACED })).filter(
        ({ line }) => line.place !== null,
      );
      for (const [at, { key, line }] of behind.entries()) {
        const order = end + (at + 1) / (2 * (behind.length + 1));
        move.put('texts', key, chat, order, { ...line, place: order });
      }
      const upTo = (at: number): number => Math.min(at, end);
      const { last, newestOther } = now;
      move.changeChat(chat, {
        status: { ...status, place: end },
        cleared: upTo(now.cleared),
        readPlace: upTo(now.readPlace),
        reported: upTo(now.reported),
        last: last === null ? null : { ...last, place: upTo(last.place) },
        newestOther:
          newestOther === null ? null : { ...newestOther, place: upTo(newestOther.place) },
      });
      await this.#goAgain(move, chat);
      await unsureAfterLoss(move, chat);
    });
    if (!isDone) return;
    this.#heads.set(chat, said);
    this.#wantRound();
  }
  /** It was invited to a later period, at a place it has read something else in. */
  #hasPassed(news: ChatNews): boolean {
    const row = this.#kept.chats.get(news.chat);
    if (row?.status == null || news.invitedAt === null || !isInvited(row, news)) return false;
    return news.period > row.status.period && news.invitedAt <= row.status.place;
  }
  /** One the server names no more, and that nothing is on its way in. */
  #isLeft(row: ChatRow | undefined): row is ChatRow {
    if (row === undefined || !this.#unnamed.has(row.chat) || !this.#isGone(row)) return false;
    const isBlocked = row.people.some((one) => this.#kept.blocked.has(one));
    return row.pending === null && !isBlocked && !this.#isFollowed(row.chat);
  }
  /** An own text the other one may not have, or may still have though it was taken back. */
  #hasDoubtful(row: ChatRow): Promise<boolean> {
    return this.#kept.move(async (move) => {
      const since = this.#host.now() - CLIENT_PACE.wordsAgainSeconds;
      const removed = await this.#removed(move, row);
      const isRecent = removed.some(({ removedAt }) => removedAt > since);
      return isRecent || (await unanswered(move, row)).length > 0;
    });
  }
  /** A chat was begun here with somebody who has begun one as well: what was written goes there. */
  async #gather(): Promise<void> {
    /** The chat of the same two people that is there, for one nothing has left for yet. */
    const thereOf = (row: ChatRow | undefined): Uuid | null => {
      if (row?.kind !== 'dm' || !row.isNew || row.pending !== null) return null;
      const there = [...this.#kept.chats.values()].find(
        (one) =>
          one.kind === 'dm' &&
          !one.isNew &&
          // One this device did not get into takes no text.
          (one.status !== null || one.trouble === null) &&
          isPair(row.people, one.people),
      );
      return there?.chat ?? null;
    };
    for (const row of [...this.#kept.chats.values()]) {
      const { chat } = row;
      if (thereOf(row) === null) continue;
      await this.#byItself('gathering', chat, () =>
        this.#inTurn(chat, () =>
          this.#kept.move(async (move) => {
            const to = thereOf(this.#kept.chats.get(chat));
            if (to !== null) await this.#moveTexts(move, chat, to);
          }),
        ),
      );
    }
  }

  /**
   * The server names a chat of two again that another one had followed, and that one no more: it has lost
   * the later of them. The two people go on in the one it has.
   */
  async #takeBack(back: readonly ChatNews[]): Promise<void> {
    for (const { chat, kind, person } of back) {
      await this.#kept.move((move) => {
        const later = this.#kept.chats.get(this.#kept.chatOf(chat));
        const isIt =
          later !== undefined &&
          !this.#kept.chats.has(chat) &&
          kind === 'dm' &&
          later.pending === null &&
          (person === null || later.people.includes(person));
        if (isIt) this.#cameBack(move, chat, later.people);
        return Promise.resolve();
      });
    }
  }
  /** This device goes on where it stood. Its numbers have to go on as well: others count them. */
  #cameBack(move: Move, chat: Uuid, people: readonly Uuid[]): void {
    const { status, waitsForYes, change: pending = null } = move.comesBack(chat);
    const isAccepted = status !== null && !waitsForYes;
    move.putChat({ ...newChat(chat, 'dm'), people, status, isAccepted, waitsForYes, pending });
  }
  /**
   * A chat that never opened here was taken for one with somebody, and the chat with that person followed
   * it. The server names another one now: it stands by itself again, and its group says who is in it.
   */
  #isUnled({ chat, person }: ChatNews): boolean {
    if (this.#kept.chats.has(chat) || this.#kept.moved.get(chat)?.isUnproven !== true) return false;
    const { people = [] } = this.#kept.chats.get(this.#kept.chatOf(chat)) ?? {};
    return person !== null && !people.includes(person);
  }
  #unlead(news: ChatNews): Promise<boolean> {
    return this.#kept.move((move) => {
      const isIt = this.#isUnled(news);
      if (isIt) {
        this.setAside.delete(news.chat);
        move.comesBack(news.chat);
      }
      return Promise.resolve(isIt);
    });
  }
  /** An id that another chat has followed is never taken for a new one: a screen may still hold it. */
  #isHeard({ chat, person }: ChatNews): boolean {
    if (this.#kept.chats.has(chat) || !this.#kept.moved.has(chat)) return true;
    const { people = [] } = this.#kept.chats.get(this.#kept.chatOf(chat)) ?? {};
    if (person !== null && !people.includes(person)) this.setAside.set(chat, 'id_used_before');
    return false;
  }
  /**
   * The conversation a chat belongs to: the first one the server names, and never one of a chat with
   * somebody else. It only leads a screen here. Who the chat is with is what its group says.
   */
  #conversationOf(move: Move, row: ChatRow, { chat, conversation }: ChatNews): Uuid | null {
    this.setAside.delete(chat);
    if (row.notJoined !== null) this.setAside.set(chat, 'older_lists');
    if (row.conversation !== null) {
      if (conversation !== null && conversation !== row.conversation) {
        this.setAside.set(chat, 'conversation_moved');
      }
      return row.conversation;
    }
    if (conversation === null || row.kind !== 'dm') return null;
    const holder = [...new Set([...this.#kept.chats.keys(), ...move.chats.keys()])]
      .map((one) => move.chat(one))
      .find((one) => one !== null && one.chat !== chat && one.conversation === conversation);
    if (holder == null) return conversation;
    // Another chat of the same two people gets it from the one it follows.
    if (!isPair(holder.people, row.people)) this.setAside.set(chat, 'conversation_taken');
    return null;
  }

  /**
   * Of a chat that never opened here only the server has said whose it is. When it names somebody else now,
   * one of the two was not true. Nothing that was said or tried under the name of before counts any more.
   */
  #isRenamed({ chat, person }: ChatNews): boolean {
    const row = this.#kept.chats.get(chat);
    if (row?.kind !== 'dm' || person === null || row.people.length === 0) return false;
    return neverOpened(row) && row.previous === null && !row.people.includes(person);
  }
  async #hear(move: Move, news: ChatNews): Promise<void> {
    const { account } = this.#core.device;
    const known = move.chat(news.chat) ?? newChat(news.chat, news.kind);
    // A request that was missing in a list once is there again.
    const isOver = known.isOver && (!isAsked(known) || isDeclined(known));
    const people =
      known.people.length === 0 && news.person !== null ? [account, news.person] : known.people;
    const row = { ...known, people, isOver };
    const conversation = this.#conversationOf(move, row, news);
    // A text from tomorrow would make all that come until then look as if they had been read.
    const read = news.read !== null && this.#isFromNow(news.read) ? news.read : null;
    const isIn = isInvited(row, news);
    const outside =
      row.status === null && !row.isNew && !isIn ? { period: news.period, place: news.head } : null;
    if (
      isOver === known.isOver &&
      people === known.people &&
      row.outside?.period === outside?.period &&
      row.outside?.place === outside?.place &&
      row.newestLists === news.lists &&
      row.conversation === conversation &&
      row.room === news.room &&
      row.isRequest === news.isRequest &&
      row.otherRead === news.otherRead &&
      (row.read ?? '') >= (read ?? '') &&
      (outside === null || row.last !== null || row.isCleared === news.isCleared)
    ) {
      return;
    }
    // Somebody's devices are others than they were.
    if (news.lists > known.newestLists) this.rests.wake(news.chat);
    const { room, isRequest, otherRead, isCleared } = news;
    move.putChat({
      ...row,
      conversation,
      room,
      isRequest,
      otherRead,
      outside,
      newestLists: Math.max(row.newestLists, news.lists),
    });
    // Whether anything stands there can only be told by the server while this device has nothing of it.
    if (outside !== null && row.last === null) move.changeChat(news.chat, { isCleared });
    if (read !== null) await this.#hasReadElsewhere(move, news.chat, read);
  }
  /**
   * Nobody is invited to a period of its own. When the server names an invitation where this device began
   * one, somebody else had begun it, and the server had said another thing before: the two have other keys
   * and read nothing of each other. The next period ends that.
   */
  async #isForeign(move: Move, { chat, invitedAt }: ChatNews): Promise<void> {
    const row = move.chat(chat);
    if (row?.status?.state !== 'active' || row.begunAt == null || row.begunAt !== invitedAt) return;
    await this.#kept.open(chat);
    const { place } = row.status;
    const broken = move.took(await this.#core.chats.skip(chat, place, true, this.#host.now()));
    move.changeChat(chat, { status: broken.status, begunAt: null });
  }
  #isFromNow(message: Uuid): boolean {
    const madeAt = parseInt(message.slice(0, 13).replace('-', ''), 16) / 1_000;
    return madeAt <= this.now() + CLIENT_PACE.clocksDifferSeconds;
  }

  /** Another device of this person has shown the chat up to that text. */
  async #hasReadElsewhere(move: Move, chat: Uuid, message: Uuid): Promise<void> {
    const row = move.chat(chat);
    if (row === null || (row.read !== null && message <= row.read)) return;
    // What comes later and is older than that text is read as well.
    move.changeChat(chat, { read: message });
    const other = row.people.find((one) => one !== this.#core.device.account);
    if (other === undefined) return;
    const { row: text } = await move.textOf(chat, other, message);
    if (text?.place != null) await this.#seen(move, chat, text.place);
  }
  /** A frame of the server: somebody has read a chat of two up to that text. */
  heardRead(of: Uuid, message: Uuid, isOwn: boolean): Promise<void> {
    const heard = this.#kept.move(async (move) => {
      const chat = this.#kept.chatOf(of);
      if (isOwn) {
        if (this.#isFromNow(message)) await this.#hasReadElsewhere(move, chat, message);
      } else if (message > (move.chat(chat)?.otherRead ?? '')) {
        move.changeChat(chat, { otherRead: message });
      }
    });
    // Nobody waits for a frame. What fails is said by the state.
    return heard.catch(() => this.#guarded(() => heard));
  }

  /**
   * A chat that was deleted and stands still before a text of a newer version: what came since cannot be
   * read, but the person learns that there is something.
   */
  async #showAgain(chats: readonly Uuid[]): Promise<void> {
    const isHidden = ({ chat, trouble, isCleared, hiddenTo }: ChatRow): boolean =>
      trouble === 'update' &&
      isCleared &&
      hiddenTo !== undefined &&
      (this.#heads.get(chat) ?? 0) > hiddenTo;
    for (const chat of chats) {
      const row = this.#kept.chats.get(chat);
      if (row === undefined || !isHidden(row)) continue;
      await this.#kept.still(row, (move, now) => {
        if (isHidden(now)) move.changeChat(chat, { isCleared: false });
        return Promise.resolve();
      });
    }
  }

  /**
   * What came to these chats, asked for together. `isAll`: the server did not say where they stand, so
   * each is asked for.
   */
  async #fetch(chats: readonly Uuid[], isAll = false): Promise<void> {
    await this.#showAgain(chats);
    // Whatever stands still does so for a reason, and waits for the next round.
    const still = new Set<Uuid>();
    let rowsOfFaults = 0;
    for (let answers = 0; answers < CLIENT_PACE.answersPerRound; answers += 1) {
      const wanted = chats.flatMap((chat) => {
        const row = this.#kept.chats.get(chat);
        const head = this.#heads.get(chat) ?? (isAll ? Infinity : 0);
        return row?.status == null ||
          this.rests.isResting('reading', chat) ||
          (row.trouble !== null && !this.#mayBeUpdated(row)) ||
          still.has(chat) ||
          row.status.place >= head
          ? []
          : [{ chat, after: row.status.place }];
      });
      if (wanted.length === 0) return;
      // The server takes so many in one request; the others come with the next.
      const part = this.rests
        .inOrder('reading', wanted)
        .slice(0, PROTECTED_LIMITS.queuesPerRequest);
      // An answer to what was asked for before a deletion says nothing of where the chat ended then.
      const deleted = new Set<Uuid>();
      for (const { chat } of part) {
        if (this.#kept.chats.get(chat)?.isClearedUnopened !== true) continue;
        deleted.add(chat);
        // Two may ask at once, and what was named since the first of them counts for both.
        if (!this.#headsSince.has(chat)) this.#headsSince.set(chat, 0);
      }
      const failed = (chat: Uuid): void => {
        this.#fails('reading', chat);
        still.add(chat);
      };
      const came = await inParts(part, (some) => this.#post.arrived(some));
      if (this.#isOfAll('reading', came)) {
        rowsOfFaults += 1;
        const { rowsOfFaultsPerRound: most } = CLIENT_PACE;
        const isEnough = rowsOfFaults >= (this.#failures > most ? 1 : most);
        if (!this.#isWell || isEnough) throw new ServerFault();
        for (const { chat } of came.alone) still.add(chat);
        continue;
      }
      for (const { chat } of came.alone) failed(chat);
      const { given: answers } = came;
      if (answers.length > 0 && this.#isAnswered()) this.#wantRound();
      const notAsked = new Set(came.left.map(({ chat }) => chat));
      const hasMore = answers.some(({ more }) => more);
      const given = answers.flatMap((answer) => answer.chats);
      for (const chat of answers.flatMap(({ broken }) => broken)) failed(chat);
      const answered = new Set(given.map(({ chat }) => chat));
      for (const { chat } of part) {
        if (!hasMore && !answered.has(chat) && !notAsked.has(chat)) still.add(chat);
      }
      await this.#each(given, async ({ chat, head, arrived }) => {
        this.#knowHead(chat, head);
        const before = this.#kept.chats.get(chat)?.status?.place;
        await this.#byItself('reading', chat, () =>
          this.#inTurn(chat, async () => {
            if (deleted.has(chat)) {
              await this.#clearedTo(chat, Math.max(head, this.#headsSince.get(chat) ?? 0));
              this.#headsSince.delete(chat);
            }
            await this.#read(chat, arrived);
          }),
        );
        const hasMoved = this.#kept.chats.get(chat)?.status?.place !== before;
        // Something came: what this person wrote there may go now.
        if (hasMoved && this.rests.wake(chat)) this.#wantRound();
        if (!hasMoved && !(hasMore && arrived.length === 0)) still.add(chat);
      });
    }
    this.#wantRound();
  }

  /**
   * Where a chat ends that was deleted before it opened here: the place that was named then may have been too
   * high, and what is written up to it now would stay out of sight without a word.
   */
  async #clearedTo(chat: Uuid, head: number): Promise<void> {
    if (this.#kept.chats.get(chat)?.isClearedUnopened !== true) return;
    await this.#kept.move((move) => {
      const row = move.chat(chat);
      if (row?.isClearedUnopened !== true) return Promise.resolve();
      move.changeChat(chat, {
        cleared: Math.min(row.cleared, Math.max(head, placeOf(row))),
        isClearedUnopened: false,
      });
      return Promise.resolve();
    });
  }
  /** Reads one chat as far as it goes, and does what it asks for on the way. */
  async #read(chat: Uuid, arrived: readonly Arrived[]): Promise<void> {
    let tried: number | null = null;
    for (;;) {
      const halt = await this.#reader.read(chat, arrived);
      if (halt?.step !== 'update') await this.#isUpdated(chat);
      if (halt === null) return;
      const isSecond = tried === halt.place;
      tried = halt.place;
      if (!(await this.#goOn(chat, halt, isSecond, arrived))) return;
    }
  }

  /** What a place that cannot be opened asks for. True: it is tried again. */
  async #goOn(
    chat: Uuid,
    halt: Halt,
    isSecond: boolean,
    arrived: readonly Arrived[],
  ): Promise<boolean> {
    const was = this.#kept.chats.get(chat);
    if (was === undefined) return false;
    const pass = async (): Promise<boolean> => {
      const item = arrived.find(({ place }) => place === halt.place);
      if (item === undefined) return false;
      return this.#kept.still(was, async (move, now) => {
        if (now.status === null || now.status.place >= item.place) return;
        await this.#kept.open(chat);
        await this.#reader.pass(move, chat, item);
      });
    };
    switch (halt.step) {
      case 'join':
        await this.#join(chat, halt.place, halt.period);
        return this.#kept.chats.get(chat)?.trouble == null;
      case 'learn': {
        // The second time the lists are the newest there are: the place says nothing to this device.
        if (isSecond) return pass();
        const learned = await this.#lists.read(chat, true);
        // It is not known what the place says while its author's list cannot be read: it stays.
        if (learned === 'held') throw new ServerFault();
        if (learned !== 'stopped') return true;
        await this.#stopFor(was, 'stopped');
        return false;
      }
      case 'update':
        this.#needUpdate.add(chat);
        await this.#stopFor(was, 'update');
        return false;
      case 'stop':
        await this.#stopFor(was, 'stopped');
        return false;
      case 'reload':
        if (isSecond) return pass();
        await this.#kept.reload(chat);
        return true;
      case 'renew_device':
        this.#setState('device');
        return false;
      case 'locked':
        this.#setState('locked');
        return false;
      case 'wait':
        return false;
    }
  }

  /** It stood still for an application that is too old, and this one has not tried yet. */
  #mayBeUpdated({ chat, trouble }: ChatRow): boolean {
    return trouble === 'update' && !this.#needUpdate.has(chat);
  }
  async #isUpdated(chat: Uuid): Promise<void> {
    const row = this.#kept.chats.get(chat);
    if (row?.trouble === 'update') await this.#stopFor(row, null);
  }
  #stopFor(was: ChatRow, trouble: ChatRow['trouble']): Promise<boolean> {
    return this.#kept.still(was, (move) => {
      move.changeChat(was.chat, { trouble });
      return Promise.resolve();
    });
  }

  /** Takes the invitation that stands at a place. */
  async #join(chat: Uuid, place: number, period: number): Promise<void> {
    const was = this.#kept.chats.get(chat);
    if (was === undefined) return;
    let invitation: Awaited<ReturnType<Post['invitation']>>;
    try {
      invitation = await this.#post.invitation(chat, place, was.kind);
    } catch (error) {
      if (!(error instanceof PostError) || error.code !== 'refused') throw error;
      const pending = this.#kept.chats.get(chat)?.pending ?? null;
      if (pending !== null && pending.way !== 'change') {
        const { prepared } = pending;
        const isIt = prepared.place === place && prepared.period === period;
        if (isIt && (await this.#isMember(chat))) {
          // It is this device's own period.
          await this.#started(chat, pending, null);
          return;
        }
      }
      // Nobody brought this device in.
      await this.#giveWay(chat, period);
      await this.#stopFor(was, 'not_in');
      return;
    }
    await this.#giveWay(chat, period);
    let isSecond = false;
    for (;;) {
      const step = await this.#tryToJoin(chat, { ...invitation, place }, period);
      if (step === null) return;
      // Another period may go by lists this device has not heard of yet: by an identity that has come back.
      const isUnheard = step === 'pass' && !isSecond && this.#kept.chats.get(chat)?.status != null;
      if (step === 'learn' || isUnheard) {
        // The lists the server gives do not fit to the chat it gives. It is asked again after a rest.
        if (isSecond) throw new ServerFault();
        isSecond = true;
        await this.#lists.read(chat, true);
        continue;
      }
      if (step === 'not_theirs' && this.#kept.chats.get(chat)?.status === null) {
        await this.#notTheirs(chat, (row) => isStill(was, row));
        return;
      }
      const trouble = step === 'update' ? 'update' : step === 'stop' ? 'stopped' : 'not_in';
      await this.#kept.still(was, async (move, row) => {
        if (trouble !== 'not_in' || row.kind === 'group') {
          move.changeChat(chat, { trouble });
        } else if (row.status !== null) {
          await this.#kept.open(chat);
          await this.#reader.leftBehind(move, chat, period, place);
          // The next period goes on from here. A device that was taken out waits for the others.
          const isBroken = move.chat(chat)?.status?.state === 'broken';
          if (isBroken) move.changeChat(chat, { trouble: null });
        } else {
          move.changeChat(chat, { trouble, unopened: { period, place } });
        }
      });
      return;
    }
  }
  /**
   * The group is not one of the two people the server named. What this person has written there was for
   * the one who was named, all of it. It goes to the chat with that one which was to follow this one. When
   * there is none, it stands in a chat of its own again, was not sent, and may be tried again. `isSo` is
   * asked in the move: another chat of the same id is left as it is.
   */
  async #notTheirs(chat: Uuid, isSo: (row: ChatRow) => boolean): Promise<void> {
    const fresh = this.#host.newId();
    const isFresh = await this.#kept.move(async (move) => {
      const row = move.chat(chat);
      if (row === null || !isSo(row)) return false;
      this.setAside.set(chat, 'wrong_person');
      const { people } = row;
      const next = [...this.#kept.chats.values()].find(({ previous }) => previous === chat);
      const waiting = await move.waiting(chat);
      const { account } = this.#core.device;
      const own = (await move.lines(chat)).flatMap(({ order, line }) =>
        line.type === 'text' && line.from.account === account ? [{ order, line }] : [],
      );
      const hasTexts = waiting.length + own.length > 0;
      // A screen may still hold an id that led here: it goes on leading to the one who was named.
      const isHeld = [...this.#kept.moved.values()].some((one) => one.to === chat);
      const to = next?.chat ?? fresh;
      if (hasTexts || isHeld) {
        if (next === undefined) move.putChat({ ...begunHere(fresh), people });
        // Also what waits there already, and what waits no more.
        for (const { order, line } of own) move.putText({ ...line, chat: to }, order);
        await this.#putTogether(move, chat, to, next === undefined ? WRONG_PERSON : null);
      }
      if (hasTexts || isHeld) {
        for (const [from, one] of this.#kept.moved) {
          if (one.to === chat) move.lead(from, { ...one, to, up: 0 });
        }
      }
      if (next !== undefined) move.changeChat(next.chat, { previous: null });
      // Who is in it is for the group to say, the next time it is tried. No sooner for another name.
      const { newestLists } = row;
      move.putChat({ ...newChat(chat, 'dm'), newestLists, trouble: 'not_in' });
      return hasTexts && next === undefined;
    });
    if (!isFresh) return;
    const route = 'GET /chat-queues/{id}/invitation';
    this.lastRefusal = { chat: fresh, route, reason: WRONG_PERSON };
  }
  /**
   * The lists a chat goes by never go back, and neither do they when another chat of the same two people
   * takes its place. Else a device that was taken out could begin one with the server's help, and write
   * under the texts of the chat that had moved on. The core does the same between two periods.
   */
  async #compareLists(
    chat: Uuid,
    people: readonly Uuid[],
    roster: readonly RosterMember[],
  ): Promise<void> {
    const now = this.#host.now();
    for (const other of [...this.#kept.chats.values()]) {
      const isBefore = other.kind === 'dm' && other.chat !== chat && other.status !== null;
      if (!isBefore || !isPair(other.people, people)) continue;
      await this.#kept.open(other.chat);
      const { binding } = await this.#core.chats.status(other.chat, now);
      if (await this.#goesBack(binding.roster, roster)) throw new OlderLists(people);
    }
  }
  /** Whether one of two rosters goes by a list from before the ones of the other. */
  async #goesBack(
    former: readonly RosterMember[],
    roster: readonly RosterMember[],
  ): Promise<boolean> {
    const now = this.#host.now();
    for (const { account, identity, listNumber } of roster) {
      const before = former.find((one) => one.account === account);
      if (before?.identity == null || before.listNumber === null) continue;
      const isSame = identity === before.identity;
      // Of two identities the newer one is the one that is known now.
      const { list } =
        account === this.#core.device.account
          ? { list: await this.#core.lists.own(now) }
          : await this.#core.lists.contact(account, now);
      if (isSame ? (listNumber ?? 0) < before.listNumber : list?.identity !== identity) return true;
    }
    return false;
  }
  /**
   * A second lock beside the one of the core. A chat this device has read goes on in a period above the one
   * it knows, whatever the server says and whatever stands in the row. Only a device that was taken out,
   * by a change it has read, may be brought in again where it was. The answer is who was in it before.
   */
  async #comesAfter(
    { state, period: known }: NonNullable<ChatRow['status']>,
    chat: Uuid,
    period: number,
  ): Promise<readonly RosterMember[]> {
    if (period < known || (period === known && state !== 'out'))
      throw new ProtectedError('wrong_period');
    return (await this.#core.chats.status(chat, this.#host.now())).binding.roster;
  }
  /** Of such a chat nothing is shown. The next text to this person begins its next period. */
  async #stayOut(
    was: ChatRow,
    period: number,
    place: number,
    people: readonly Uuid[],
  ): Promise<void> {
    const { chat } = was;
    const { account } = this.#core.device;
    await this.#kept.still(was, (move) => {
      this.setAside.set(chat, 'older_lists');
      const shown = [...this.#kept.chats.values()].find(
        (one) =>
          one.kind === 'dm' &&
          one.chat !== chat &&
          one.status !== null &&
          isPair(one.people, people),
      );
      const by = people.find((one) => one !== account);
      if (shown?.status != null && by !== undefined) {
        const at = this.#host.now();
        const note = {
          type: 'set_aside',
          chat: shown.chat,
          place: shown.status.place + 0.3,
          at,
          by,
        } as const;
        move.put('texts', keyOfNote(note), note.chat, note.place, note);
      }
      const outside = { period, place: Math.max(place, this.#heads.get(chat) ?? 0) };
      const passedInvitation = place;
      // Whatever kept it out before is over: what is begun here has to go.
      const isOut = { notJoined: period, outside, passedInvitation, trouble: null };
      move.changeChat(chat, { ...isOut, people, isNew: false });
      return Promise.resolve();
    });
  }
  /** Null when it is in, or stays out of it. */
  async #tryToJoin(
    chat: Uuid,
    invitation: Awaited<ReturnType<Post['invitation']>> & { place: number },
    period: number,
  ): Promise<Step | 'not_theirs' | null> {
    const { account } = this.#core.device;
    const now = this.#host.now();
    const was = this.#kept.chats.get(chat);
    try {
      await this.#kept.move(async (move) => {
        let known = move.chat(chat);
        if (known === null) return;
        // A chat of two never changes its people. Of a new one only the server has said who they are, and
        // that is not taken for true: the group says it, and is looked at below.
        const people = known.kind === 'dm' && known.people.length > 0 ? known.people : null;
        const expected = { chat, kind: known.kind, period, people };
        // The core compares with the period before, and has it only of a chat that is open.
        if (known.status !== null) await this.#kept.open(chat);
        const former =
          known.status === null ? null : await this.#comesAfter(known.status, chat, period);
        let { status } = move.took(await this.#core.chats.join({ ...invitation, expected, now }));
        this.#kept.isOpen(chat, true);
        const { binding } = await this.#core.chats.status(chat, now);
        if (
          former !== null &&
          known.kind === 'dm' &&
          (await this.#goesBack(former, binding.roster))
        ) {
          throw new ProtectedError('change_refused');
        }
        const inside = binding.roster
          .filter(({ role }) => role !== 'invited')
          .map((person) => person.account);
        const isPair = inside.length === 2 && inside.includes(account);
        if (known.kind === 'dm' && known.status === null && isPair) {
          await this.#compareLists(chat, inside, binding.roster);
        }
        const isOwn = inside.length === 1 && inside[0] === account;
        if ((known.kind === 'dm' && !isPair) || (known.kind === 'own' && !isOwn)) {
          throw new ProtectedError('binding_mismatch');
        }
        if (this.#devices.isLinked && known.status === null) known = { ...known, outside: null };
        // An own device has brought this one in: the invitation is signed with its name. It does so only in
        // a chat this person has begun or accepted. Any other chat waits for a yes, from the first moment on.
        if (known.status === null && status.state !== 'request') {
          known = { ...known, waitsForYes: false };
        }
        // From then on the core follows what is known here, and never the other way.
        if (status.state === 'request' && !known.waitsForYes) {
          ({ status } = move.took(await this.#core.chats.acceptRequest(chat, now)));
        }
        await this.#reader.joined(move, known, status, inside, now);
        // The others bring it into the chats once they have heard its name.
        if (isOwn && known.kind === 'own') {
          const before = await this.#kept.outgoing(chat);
          await this.#tellOwn(move, chat, this.#nameWord(), (before.at(-1)?.number ?? 0) + 1);
        }
        await this.#sayAgain(move, chat);
        await this.#reader.clearDue(move, chat);
      });
      return null;
    } catch (error) {
      if (error instanceof OlderLists) {
        if (was !== undefined) await this.#stayOut(was, period, invitation.place, error.people);
        return null;
      }
      if (!(error instanceof ProtectedError)) throw error;
      if (error.code === 'binding_mismatch') return 'not_theirs';
      return stepAfter(error.code);
    }
  }

  /**
   * Compares by a code: the one that was scanned, or the one under the digits that were shown when the
   * person says that they are the same. Another identity may have come since then, and that one nobody
   * has compared.
   */
  compare(person: Uuid, code: string): Promise<Comparison> {
    return this.#kept.move(async (move) =>
      move.took(await this.#core.numbers.scan(person, code, this.now())),
    );
  }

  // Writing

  /**
   * Keeps a text and sends it. Answered once it is stored: from then on it goes by itself, also after the
   * application was closed. The same message id a second time changes nothing.
   */
  async send(input: {
    chat: Named;
    message: Uuid;
    content: ProtectedContent;
    replyTo?: Uuid | null;
    files?: readonly Uint8Array[];
    uploads?: readonly Uuid[];
  }): Promise<void> {
    if (!MESSAGE_ID.test(input.message)) throw new AskedError('message_id_invalid');
    if (!maySend(input.content, input.files?.length ?? 0)) throw new AskedError('content_invalid');
    const [chat, isRead] = await this.#kept.move(async (move) => {
      // Only now: another chat may have taken the place of this one while the move waited.
      const chat = this.#kept.chatOf(idOf(input.chat));
      const row = move.chat(chat);
      if (row === null) throw new ProtectedError('unknown_chat');
      this.#mustBeAs(input.chat, row);
      // Whoever writes has read what stands there now, and not what comes before the text goes out.
      const { newestOther } = row;
      const isRead = newestOther !== null && newestOther.place > row.readPlace;
      if (isRead) {
        await this.#countUnread(move, chat, newestOther.place);
        this.#reader.hasRead(move, chat, newestOther.message);
      }
      const before = await this.#kept.outgoing(chat);
      wroteFirst(move, chat);
      await this.#put(move, { ...input, chat }, (before.at(-1)?.number ?? 0) + 1);
      return [chat, isRead] as const;
    });
    void this.#guarded(async () => {
      await this.#workNow(chat);
      if (isRead) await this.#errands.run();
    });
  }
  /** The person waits for it: it is tried at once, also where the server failed a moment ago. */
  #workNow(chat: Uuid): Promise<void> {
    const work = () => this.#inBothTurns(chat, () => this.#work(chat, false));
    return this.#byItself('writing', chat, work, true);
  }
  /** Within a move. `number`: its place among those that wait. */
  /** `writtenFor`: of a text that goes again, whom it was written for then. */
  async #put(
    move: Move,
    input: Omit<Parameters<Engine['send']>[0], 'chat'> & { chat: Uuid; writtenFor?: WrittenFor },
    number: number,
  ): Promise<void> {
    const { chat, message, content, replyTo = null, files = [], uploads = [] } = input;
    const time = this.#host.now();
    if ((await move.outgoing(message)) !== null || (await move.ownText(message)) !== null) return;
    const writtenFor = input.writtenFor ?? this.#writtenForIn(move, chat);
    const replyMark = replyTo === null ? null : ((await this.#markOf(move, chat, replyTo)) ?? null);
    move.putOutgoing({
      chat,
      message,
      writtenFor,
      number,
      time,
      state: 'not_sent',
      waitsFor: null,
      refusal: null,
      isWanted: false,
      isDropped: false,
      replyTo,
      replyMark,
      content,
      files,
      uploads,
      sealed: null,
    });
    move.changeChat(chat, { hasOutgoing: true });
    if (!isShown(content)) return;
    move.changeChat(chat, { isCleared: false });
    const from = { account: this.#core.device.account, device: this.#core.device.device };
    move.putText(
      {
        type: 'text',
        key: message,
        chat,
        message,
        writtenFor,
        from,
        time,
        place: null,
        replyTo,
        replyMark,
        content,
        files,
        state: 'sending',
        contentHash: null,
        removeToken: null,
      },
      UNPLACED + number,
    );
  }

  /**
   * The mark of a text of this chat, of whoever wrote it unless it is an own one that is meant. Null: its
   * id is enough. Undefined: it is not here.
   */
  async #markOf(
    move: Move,
    chat: Uuid,
    message: Uuid,
    people: readonly Uuid[] = move.chat(chat)?.people ?? [],
  ): Promise<Hash | null | undefined> {
    for (const account of people) {
      const { row } = await move.textOf(chat, account, message);
      if (row !== null) return markOf(row);
    }
    return undefined;
  }

  /** Of what is written now. To somebody nobody has named yet nothing is written. */
  #writtenForIn(move: Move, chat: Uuid): WrittenFor {
    const row = move.chat(chat);
    const writtenFor = row === null ? null : writtenForIn(row, this.#core.device.account);
    if (writtenFor === null) throw new AskedError(WRONG_PERSON);
    return writtenFor;
  }

  /** The first chat with somebody: it begins with its first text. The chat's id is made here. */
  begin(person: Uuid): Promise<Uuid> {
    return this.#kept.move((move) => {
      const known = [...this.#kept.chats.values()]
        .filter(
          ({ kind, people, previous }) =>
            kind === 'dm' && previous === null && people.includes(person),
        )
        // One this device is in has what was written; the others are to follow it, or it them.
        .sort((one, two) =>
          (one.status === null) === (two.status === null)
            ? one.chat.localeCompare(two.chat)
            : Number(one.status === null) - Number(two.status === null),
        )[0];
      if (known !== undefined) return Promise.resolve(known.chat);
      const chat = this.#host.newId();
      move.putChat({ ...begunHere(chat), people: [this.#core.device.account, person] });
      return Promise.resolve(chat);
    });
  }

  /** One that may not have been read goes once more, as a text of now. The one from before gives way. */
  async #sendAnother(message: Uuid): Promise<void> {
    const chat = await this.#kept.move(async (move) => {
      const text = await move.ownText(message);
      if (text?.isUnsure == null || text.content === null) return null;
      const { chat, content, files, replyTo, writtenFor } = text;
      if (writtenFor === null) return null;
      const sentAgainAs = this.#host.newMessageId();
      move.putText({ ...text, sentAgainAs }, text.place ?? 0);
      const before = await this.#kept.outgoing(chat);
      const again = {
        ...{ chat, message: sentAgainAs, files, replyTo, writtenFor },
        content:
          content.t === 'text'
            ? { ...content, again: namesBefore({ message, mark: markOf(text) }, content) }
            : content,
      };
      await this.#put(move, again, (before.at(-1)?.number ?? 0) + 1);
      return chat;
    });
    if (chat !== null) await this.#guarded(() => this.#workNow(chat));
  }
  /** "Try again", "Send now" or "Send again" under a text. */
  async sendAgain(message: Uuid): Promise<void> {
    const chat = await this.#kept.move(async (move) => {
      const row = await move.outgoing(message);
      if (row === null) return null;
      move.putOutgoing({ ...row, state: 'not_sent', isWanted: true, refusal: null });
      move.changeChat(row.chat, { refusals: null });
      if (['keys_later', 'keys_missing'].includes(row.waitsFor?.reason ?? '')) {
        await this.#mayAskOnceMore(move, move.chat(row.chat)?.people ?? []);
      }
      return row.chat;
    });
    if (chat !== null) await this.#guarded(() => this.#workNow(chat));
    else await this.#sendAnother(message);
  }

  /** "Discard". One whose answer is not known stays: it may have been sent. */
  discard(message: Uuid): Promise<boolean> {
    return this.#kept.move(async (move) => {
      const row = await move.outgoing(message);
      if (row === null || (row.sealed !== null && row.sealed.isBack !== true)) return false;
      // The other one may have had it before the chat was lost.
      if (row.goesAgain !== undefined) return false;
      if (row.sealed !== null) {
        await this.#kept.open(row.chat);
        move.took(await this.#core.chats.unsent(row.chat, message));
      }
      move.dropOutgoing(message);
      move.put('texts', message, row.chat, 0, null);
      const { content } = row;
      if (content.t === 'remove') {
        await this.#reader.standsAgain(move, row.chat, content.message);
      }
      const chat = move.chat(row.chat);
      const others = (await this.#kept.outgoing(row.chat)).filter((one) => one.message !== message);
      if (chat?.last === null && chat.cleared > 0 && others.length === 0) {
        move.changeChat(row.chat, { isCleared: true });
      }
      return true;
    });
  }

  async #sayYes({ chat, conversation, isOver }: ChatRow): Promise<void> {
    try {
      await this.#post.accept(chat, conversation);
    } catch (error) {
      // One that has ended is accepted here all the same: the next text begins another chat.
      if (!isOver) throw error;
    }
  }
  /** Whose name stood over a chat when something was said about it. What is said counts for nobody else. */
  #mustBeAs(shown: Named, row: ChatRow | null): void {
    if (typeof shown === 'string' || row === null) return;
    const now = onScreen(row, this.#core.device.account);
    const isSame =
      now.kind === 'dm'
        ? shown.kind === 'dm' && shown.person === now.person
        : shown.kind === now.kind;
    if (!isSame) throw new AskedError(WRONG_PERSON);
  }
  /** The chat behind the id a screen holds, when it is the one the screen shows. */
  shownAs(shown: ChatOnScreen): Uuid {
    const chat = this.#kept.chatOf(shown.chat);
    this.#mustBeAs(shown, this.#kept.chats.get(chat) ?? null);
    return chat;
  }
  /**
   * "Accept" under a request. From here on this device writes to the chat. `person`: the one whose name
   * stood there. While the server is told, the chat may turn out to be with somebody else: the yes was not
   * said to that one.
   */
  async accept(of: Named): Promise<void> {
    const asked = this.#kept.chats.get(this.#kept.chatOf(idOf(of)));
    if (asked === undefined) return;
    this.#mustBeAs(of, asked);
    const named = onScreen(asked, this.#core.device.account);
    if (isAsked(asked) || asked.isRequest) await this.#sayYes(asked);
    // Another chat with the same person may have taken its place meanwhile.
    const chat = await this.#kept.move(async (move) => {
      const chat = this.#kept.chatOf(idOf(of));
      const known = move.chat(chat);
      if (known === null) return chat;
      this.#mustBeAs(named, known);
      if (known.status === null) {
        // Its keys come with the next text of either side.
        move.changeChat(chat, { isRequest: false, isAccepted: true });
        await this.#tellAccepted(move, chat);
        return chat;
      }
      await this.#kept.open(chat);
      const { status } = move.took(await this.#core.chats.acceptRequest(chat, this.#host.now()));
      move.stands(chat, status);
      move.changeChat(chat, { isRequest: false, isAccepted: true });
      await this.#tellAccepted(move, chat);
      // Now the other one may see how far this person has read.
      const message = await this.#newestSeen(move, chat, 0);
      if (message !== null) this.#reader.hasRead(move, chat, message);
      // And hears what was taken back in a chat before this one, if the server has lost that.
      await this.#sayAgain(move, chat);
      return chat;
    });
    void this.#guarded(async () => {
      const own = this.#own;
      if (own !== null) await this.#inTurn(own, () => this.#work(own, false));
      await this.#errands.run();
      // A chat this person was about to begin as well gives way to this one now.
      const now = this.#kept.chats.get(chat);
      const begun = now === undefined ? null : await this.#beginningBefore(now, null);
      if (begun !== null) {
        this.#waitsNoMore(begun);
        await this.#guarded(() => this.#inBothTurns(begun, () => this.#work(begun, false)));
      }
      await this.#inBothTurns(chat, () => this.#work(chat, false));
    });
  }

  /** Takes an own text away, here and on every device, once the server has the word of it. */
  async remove(from: Named, message: Uuid): Promise<void> {
    const chat = await this.#kept.move(async (move) => {
      const named = this.#kept.chatOf(idOf(from));
      this.#mustBeAs(from, move.chat(named));
      const text = await move.ownText(message);
      if (text === null || text.content === null || text.writtenFor === null) return null;
      // It may have gone over into the next chat of the same two people since the screen was drawn.
      const { chat } = text;
      if (chat !== named && !hasSamePeople(move, named, chat)) return null;
      const waiting = await move.waiting(chat);
      // On its way, it may stand on the screen as sent: the server had lost it. The word goes behind it. One
      // that never left this device is discarded, and not taken back.
      const onItsWay = await move.outgoing(message);
      const hasLeft = onItsWay?.sealed != null || onItsWay?.goesAgain !== undefined;
      if (text.state === 'sending' && !hasLeft) return null;
      // Under every id it was sent with: each may be a text the other one has.
      const ids = [message];
      const lines = await move.lines(chat);
      for (const id of ids) {
        for (const { line } of lines) {
          if (line.type === 'text' && line.sentAgainAs === id && !ids.includes(line.message)) {
            ids.push(line.message);
          }
        }
      }
      let number = waiting.at(-1)?.number ?? 0;
      const self = [this.#core.device.account];
      let isNew = false;
      for (const id of ids.reverse()) {
        // The text another chat is to begin with waits there, and not in this one.
        const again = await move.outgoing(id);
        if (again?.goesAgain !== undefined && again.sealed === null) {
          await this.#letStand(move, again, false);
        }
        const words = waiting.filter(
          ({ content }) => content.t === 'remove' && content.message === id,
        );
        // It is on its way already, or was refused and is asked for again.
        if (words.some(({ state }) => state !== 'refused')) continue;
        for (const word of words) move.dropOutgoing(word.message);
        number += 1;
        isNew = true;
        const word = waitsNew(chat, text.writtenFor, this.#host.newMessageId(), {
          t: 'remove',
          message: id,
          mark: (await this.#markOf(move, chat, id, self)) ?? null,
        });
        move.putOutgoing({ ...word, number, time: this.#host.now() });
        // Noted now: the server may lose the word with the chat before anybody has read it.
        const taken = lines.find(({ line }) => line.type === 'text' && line.message === id);
        if (taken?.line.type === 'text') {
          move.putText({ ...taken.line, removedAt: this.#host.now() }, taken.order);
        }
      }
      if (isNew) move.changeChat(chat, { hasOutgoing: true });
      return isNew ? chat : null;
    });
    if (chat !== null) void this.#guarded(() => this.#workNow(chat));
  }

  /** Hides somebody's texts, and the chat with them, on this device at once. The server is told after it. */
  async block(person: Uuid, isBlocked: boolean): Promise<void> {
    this.#sayBlocked({ person, isBlocked });
    await this.#kept.hide(
      (blocked) => {
        if (isBlocked) blocked.add(person);
        else blocked.delete(person);
      },
      (move) => {
        putErrand(move, { do: 'block', person, isBlocked });
      },
    );
    void this.#guarded(() => this.#errands.run());
  }
  /** Says who is reported, and blocks. The same id again is the same report. */
  async report(id: Uuid, person: Uuid): Promise<void> {
    this.#sayBlocked({ person, isBlocked: true });
    await this.#kept.hide(
      (blocked) => blocked.add(person),
      (move) => {
        putErrand(move, { do: 'report', id, person });
        putErrand(move, { do: 'block', person, isBlocked: true });
      },
    );
    void this.#guarded(() => this.#errands.run());
  }
  /**
   * The server has taken this word already. An older one of this device that waits goes no more. One that is
   * on its way may reach the server after it, so then this one is told as well, behind it.
   */
  async heardBlock(person: Uuid, isBlocked: boolean, pressed?: Uuid): Promise<void> {
    const said = pressed === undefined ? [] : (this.#blockPresses.get(pressed) ?? []);
    if (pressed !== undefined) this.#blockPresses.delete(pressed);
    const newer = said.findLast((word) => word.person === person);
    if (newer !== undefined) {
      // Which of the two the server took last nobody can say, so it hears the newer one once more.
      await this.#kept.move((move) => {
        putErrand(move, { do: 'block', ...newer });
        return Promise.resolve();
      });
      void this.#guarded(() => this.#errands.run());
      return;
    }
    this.#sayBlocked({ person, isBlocked });
    await this.#kept.hide(
      (blocked) => {
        if (isBlocked) blocked.add(person);
        else blocked.delete(person);
      },
      (move) => {
        this.#errands.isTold(move, { do: 'block', person, isBlocked });
      },
    );
    void this.#guarded(() => this.#errands.run());
  }
  #sayBlocked(word: BlockedWord): void {
    for (const { words } of this.#blockedAsks.values()) words.push(word);
    for (const words of this.#blockPresses.values()) words.push(word);
  }
  /** At the press: what is said about somebody from here on is newer than that word. */
  beforeBlock(): Uuid {
    const pressed = this.#host.newId();
    this.#blockPresses.set(pressed, []);
    const [oldest] = this.#blockPresses.keys();
    if (this.#blockPresses.size > CLIENT_PACE.blockedAsksAtOnce && oldest !== undefined) {
      this.#blockPresses.delete(oldest);
    }
    return pressed;
  }
  /**
   * Before the application asks the server whom this person has blocked. The answer is given to
   * `setBlocked` with what is given here: whatever this person says meanwhile is newer than the answer.
   */
  async beforeBlocked(): Promise<Uuid> {
    const asked = this.#host.newId();
    const ask: BlockedAsk = { waited: [], words: [] };
    this.#blockedAsks.set(asked, ask);
    const [oldest] = this.#blockedAsks.keys();
    if (this.#blockedAsks.size > CLIENT_PACE.blockedAsksAtOnce && oldest !== undefined) {
      this.#blockedAsks.delete(oldest);
    }
    // What the server has not heard yet may reach it after it has made its answer.
    ask.waited = await this.#errands.blocks();
    return asked;
  }
  /**
   * Everybody this person has blocked, as the server says it. A word of this person counts more, from when
   * the server was asked, and so does a later answer. False: this one is not taken, and is asked for anew.
   */
  async setBlocked(asked: Uuid, people: readonly Uuid[]): Promise<boolean> {
    const ask = this.#blockedAsks.get(asked);
    if (ask === undefined) return false;
    const { waited, words } = ask;
    // Answers to what was asked before are older.
    for (const one of [...this.#blockedAsks.keys()]) {
      this.#blockedAsks.delete(one);
      if (one === asked) break;
    }
    const waiting = await this.#errands.blocks();
    await this.#kept.hide((blocked) => {
      blocked.clear();
      for (const person of people) blocked.add(person);
      for (const { person, isBlocked } of [...waited, ...words, ...waiting]) {
        if (isBlocked) blocked.add(person);
        else blocked.delete(person);
      }
    });
    // What waited when the server was asked, and stands in its answer, has arrived: only the answer to it
    // was lost. Told once more it could undo what was said elsewhere since.
    for (const word of waited) {
      const isNewest = !words.some(({ person }) => person === word.person);
      const isThere = people.includes(word.person) === word.isBlocked;
      if (isNewest && isThere) await this.#errands.hasArrived(word);
    }
    return true;
  }

  /** The person has seen the chat up to a place. */
  async markRead(of: Named, upTo: LineStand): Promise<void> {
    const isTold = await this.#kept.move(async (move) => {
      const chat = this.#kept.chatOf(idOf(of));
      const row = move.chat(chat);
      if (row === null) return false;
      this.#mustBeAs(of, row);
      // Counted in another chat it says nothing here: seen a little later is no harm, seen by nobody is.
      const place = this.#kept.orderIn(chat, upTo);
      // One that waits does not tell which of the others were there to be seen.
      if (place === null || place >= UNPLACED || place <= row.readPlace) return false;
      await this.#seen(move, chat, place);
      const message = await this.#newestSeen(move, chat, row.readPlace);
      if (message !== null) this.#reader.hasRead(move, chat, message);
      return row.kind === 'dm';
    });
    if (isTold) void this.#guarded(() => this.#errands.run());
  }
  async #seen(move: Move, chat: Uuid, place: number): Promise<void> {
    const now = move.chat(chat);
    if (now === null || place <= now.readPlace) return;
    await this.#countUnread(move, chat, place);
  }
  async #countUnread(move: Move, chat: Uuid, readPlace: number): Promise<void> {
    const { account } = this.#core.device;
    const above = await move.lines(chat, { after: readPlace, before: UNPLACED });
    const others = above.filter(
      ({ line }) => line.type === 'text' && line.from.account !== account,
    );
    const unread = others.filter(({ line }) => line.type === 'text' && isOnScreen(line)).length;
    // Behind the last one that is shown there may be one that is not, and was read all the same.
    // The lines of a chat this one has followed stand below 0.
    const last = unread === 0 ? (others.at(-1)?.order ?? readPlace) : readPlace;
    move.changeChat(chat, { readPlace: Math.max(readPlace, last), unread });
  }
  /** The newest text of the other one that was seen, above the place seen before. */
  async #newestSeen(move: Move, chat: Uuid, before: number): Promise<Uuid | null> {
    const row = move.chat(chat);
    if (row?.kind !== 'dm' || row.newestOther === null) return null;
    const { newestOther, readPlace } = row;
    if (newestOther.place <= readPlace) return newestOther.message;
    // What stands above the first place was written in a chat of before. The server knows nothing of it.
    const after = Math.max(before, 0);
    const lines = await this.#kept.lines(chat, { after, before: readPlace + 0.5 });
    const { account } = this.#core.device;
    const seen = lines.flatMap(({ line }) =>
      line.type === 'text' && line.from.account !== account ? [line.message] : [],
    );
    return seen.at(-1) ?? null;
  }

  /**
   * "Delete conversation": takes the texts of a chat of two away from this device, what was not sent yet
   * among them, and from the other devices of this person. The other one keeps theirs. A new text brings
   * the chat back, with that text alone. `upTo`: the newest line that was on the screen. What came in
   * behind it was seen by nobody, and stays.
   */
  async deleteChat(of: Named, upTo: LineStand | null = null): Promise<void> {
    const chat = await this.#kept.move(async (move) => {
      const chat = this.#kept.chatOf(idOf(of));
      const row = move.chat(chat);
      if (row === null) return chat;
      if (row.kind !== 'dm') throw new AskedError('not_of_two_people');
      this.#mustBeAs(of, row);
      // One that could not be opened is declined up to where the server says that it stands.
      const newest =
        row.status === null ? Math.max(placeOf(row), this.#heads.get(chat) ?? 0) : placeOf(row);
      const seen = upTo === null || row.status === null ? null : this.#kept.orderIn(chat, upTo);
      // One that waits stands below all others, and does not tell which of them were there to be seen.
      const isPlaced = seen !== null && seen < UNPLACED;
      const place = isPlaced ? Math.min(Math.max(Math.floor(seen), 0), newest) : newest;
      await this.#reader.clear(move, chat, place, true);
      if (row.status === null && place > placeOf(row)) {
        move.changeChat(chat, { isClearedUnopened: true });
      }
      if (row.trouble === 'update') {
        const hiddenTo = Math.max(place + 1, this.#heads.get(chat) ?? 0);
        move.changeChat(chat, { hiddenTo });
      }
      if (place === 0) return chat;
      // Whose chat it is that never opened here, the server alone has said. To clear a stranger's is to
      // decline them, and this person has deleted a conversation with somebody they know.
      if (neverOpened(row) && !isAsked(row) && !row.isRequest) return chat;
      putErrand(move, { do: 'cleared', chat, place });
      await this.#tellCleared(move, chat, place);
      return chat;
    });
    void this.#guarded(async () => {
      const own = this.#own;
      if (own !== null) await this.#inTurn(own, () => this.#work(own, false));
      await this.#errands.run();
      await this.#inBothTurns(chat, () => this.#work(chat, false));
    });
  }
  /** The other devices of this person hear it from this one. By the server's word they delete nothing. */
  #tellCleared(move: Move, chat: Uuid, place: number): Promise<void> {
    return this.#tellOthers(move, { t: 'own_cleared', chat, place });
  }
  #otherOf({ people }: ChatRow): Uuid | null {
    return people.find((one) => one !== this.#core.device.account) ?? null;
  }
  /** Nor do they accept anybody by it. */
  async #tellAccepted(move: Move, chat: Uuid): Promise<void> {
    const row = move.chat(chat);
    const person = row?.kind === 'dm' ? this.#otherOf(row) : null;
    if (row !== null && person !== null) await this.#tellOthers(move, acceptedNote(row, person));
  }
  async #tellOthers(move: Move, word: ProtectedContent): Promise<void> {
    const own = this.#own;
    const list = await this.#core.lists.own(this.now());
    if (own === null || (list?.devices.length ?? 0) < 2) return;
    const before = await this.#kept.outgoing(own);
    await this.#tellOwn(move, own, word, (before.at(-1)?.number ?? 0) + 1);
  }

  /** Everything a chat has to tell the server, one step after the other. */
  async #work(chat: Uuid, mayRenew: boolean): Promise<void> {
    const step = async (): Promise<Done> => {
      const meant = await this.#firstWaiting(chat);
      try {
        if (!(await this.#devices.ready())) throw new Waits('not_in');
        return await this.#step(chat, mayRenew);
      } catch (error) {
        if (!(error instanceof PostError) || error.code !== 'refused') throw error;
        return this.#afterRefusal(chat, error, { mayRenew, meant });
      }
    };
    try {
      let steps = 0;
      for (let tries = 0; tries < CLIENT_PACE.triesInARow && steps < CLIENT_PACE.stepsInARow;) {
        const done = await step();
        steps += 1;
        if (done === 'nothing_left') {
          this.#waitsNoMore(chat);
          return;
        }
        // Others were faster, and what this device goes by is over.
        if (done === 'read_first') tries += 1;
      }
      throw new Waits('later');
    } catch (error) {
      if (error instanceof Waits) {
        // Nothing that is waited for can come in a chat the server does not have any more.
        const row = this.#kept.chats.get(chat);
        const isLost = this.#unnamed.has(chat) && this.#isGone(row) && row?.pending === null;
        if (isLost && IN_THE_CHAT.includes(error.reason)) {
          await this.#isOver(row);
          this.#wantRound();
          return;
        }
        await this.#letWait(chat, error);
        this.#lookLater(chat, error);
        return;
      }
      if (error instanceof PostError && (error.code === 'no_answer' || error.code === 'later')) {
        const reason =
          error.code !== 'later' ? 'offline' : PAUSES.includes(error.reason) ? 'paused' : 'later';
        await this.#letWait(chat, new Waits(reason));
      }
      throw error;
    }
  }

  /**
   * A chat whose texts wait is looked at again after a pause that grows, whatever they wait for: nothing
   * in this makes a device ask, or encrypt, every few seconds for hours. What the person does, or what
   * comes in and changes the chat, is not kept waiting by it.
   */
  #lookLater(chat: Uuid, { reason, account, afterSeconds }: Waits): void {
    // Nobody has to be asked whether these are over.
    const isHere = ['request', 'device_waiting', 'update'].includes(reason);
    const row = this.#kept.chats.get(chat);
    // One that came to nothing is there no more: what was to be written in it waits in the one before.
    if (row === undefined || isHere || (row.trouble !== null && !hasNewLists(row))) {
      this.#waitsNoMore(chat);
      return;
    }
    const before = this.rests.whyOf(chat);
    const why = { reason, account, stood: this.#standsOf(chat) };
    const isUnanswered = account !== null && this.#lists.isUnanswered(account);
    // A request that failed comes another way (`#fails`): here the server has answered.
    const isForOther = !isUnanswered;
    this.#noteRest('waiting', chat, this.rests.waits(chat, why, afterSeconds, isForOther));
    if (this.rests.whyOf(chat)?.since !== before?.since) this.#kept.onStored([chat]);
    this.#roundIn(this.rests.nextAfter(this.#host.now()) ?? 0);
  }
  #waitsNoMore(chat: Uuid): void {
    if (!this.rests.went('waiting', chat)) return;
    this.#noteRest('waiting', chat, null);
    this.#kept.onStored([chat]);
  }
  /** What the next step of a chat goes by. */
  #standsOf(chat: Uuid): string {
    const row = this.#kept.chats.get(chat);
    if (row === undefined) return '';
    const { status, trouble, isNew, isOver, isRequest, takenAt, lists, newestLists, previous } =
      row;
    const { period = 0, epoch = 0, state = null } = status ?? {};
    const group = [period, epoch, state, trouble, lists, newestLists];
    const { length } = row.people;
    return JSON.stringify([...group, isNew, isOver, isRequest, takenAt, previous, length]);
  }

  /**
   * The server said no to something a text needed before it, or to what the chat itself wanted. The same
   * question would get the same answer: the text is "not sent", and the person may try it again.
   */
  async #firstWaiting(chat: Uuid): Promise<OutgoingRow | undefined> {
    return (await this.#kept.outgoing(chat)).find(({ state }) => !isStuck(state));
  }
  /** `meant`: the text that was first when the server was asked. */
  async #afterRefusal(
    chat: Uuid,
    { route, reason }: PostError,
    { mayRenew, meant }: { mayRenew: boolean; meant: OutgoingRow | undefined },
  ): Promise<Done> {
    this.lastRefusal = { chat, route, reason };
    const row = this.#kept.chats.get(chat);
    if (row === undefined) return 'nothing_left';
    if (row.takenAt !== null || row.wantsChange) {
      await this.#kept.still(row, (move, { takenAt }) => {
        move.changeChat(chat, { wantsChange: false });
        if (takenAt === row.takenAt) move.changeChat(chat, { takenAt: null });
        return Promise.resolve();
      });
      // Three times is enough for the text that waits for the same change.
      if (!this.#isEnough(row)) return 'read_first';
    }
    if (mayRenew && this.#isRenewalDue(row)) {
      const { renewalPutOffSeconds } = CLIENT_PACE;
      this.#noRenewalBefore.set(chat, this.#host.now() + renewalPutOffSeconds);
      return 'read_first';
    }
    const next = await this.#firstWaiting(chat);
    // It was discarded or written meanwhile. The no was not about this one, which is tried by itself.
    if (next !== undefined && meant?.message !== next.message) return 'went';
    if (next !== undefined && reason === NOT_ACCEPTED && !this.#isEnough(row))
      throw new Waits('later');
    if (next !== undefined && reason === 'not_found' && this.#isGone(row)) {
      await this.#isOver(row);
      return 'went';
    }
    if (row.isOver && !isAsked(row)) {
      // It was no end after all: somebody is blocked. The next text asks once more.
      await this.#kept.still(row, async (move) => {
        move.changeChat(chat, { isOver: false });
        await this.#standStill(move, chat);
      });
      if (next?.goesAgain !== undefined) return 'went';
    }
    if (next === undefined) return 'nothing_left';
    // One that may have arrived is not called "not sent".
    if (next.sealed !== null && next.sealed.isBack !== true) throw new Waits('later');
    this.#stands.delete(chat);
    await this.#notStored(next, { state: 'refused', refusal: reason });
    return 'went';
  }

  async #step(chat: Uuid, mayRenew: boolean): Promise<Done> {
    const row = this.#kept.chats.get(chat);
    if (row === undefined) return 'nothing_left';
    const { takenAt } = row;
    if (takenAt !== null) {
      await this.#post.invitationTaken(chat, takenAt);
      await this.#kept.still(row, (move, now) => {
        // Another one may have been taken since, which the server has not heard of.
        if (now.takenAt === takenAt) move.changeChat(chat, { takenAt: null });
        return Promise.resolve();
      });
      return 'went';
    }
    const next = await this.#firstWaiting(chat);
    if (this.#devices.state === 'waiting') {
      // The other devices have not told this one everything yet.
      if (next === undefined) return 'nothing_left';
      throw new Waits('device_waiting');
    }
    if (row.isOver) {
      if (next === undefined || this.#isFollowed(chat)) return 'nothing_left';
      if (isAsked(row) && !isDeclined(row)) throw new Waits('request');
      if ((await this.#beginningBefore(row, next)) !== null) throw new Waits('later');
      if (await this.#oldestFirst(chat)) return 'went';
      if (await this.#isNotToday(next)) return 'went';
      return this.#beginAnew(chat, next);
    }
    if (hasNewLists(row)) {
      // A person whose list was forged may have begun anew since.
      const learned = await this.#lists.read(chat);
      if (learned === 'held') throw this.#withoutList(row.people);
      if (learned === 'stopped') throw new Waits('stopped');
      await this.#stopFor(row, null);
      await this.#readFirst(chat);
      return 'went';
    }
    // Whether this person has said yes is known here. That the server calls it no request is none.
    if (this.#isShutOut(row) && !row.waitsForYes) {
      await this.#kept.still(row, (move, now) => {
        const isShutOut = this.#isShutOut(now) && !now.waitsForYes;
        if (isShutOut) move.changeChat(chat, this.#throughNextPeriod(now));
        return Promise.resolve();
      });
      return 'went';
    }
    if (row.trouble !== null) {
      if (next === undefined) return 'nothing_left';
      throw new Waits(isAsked(row) ? 'request' : row.trouble);
    }
    if (row.pending !== null) {
      return row.pending.way === 'change'
        ? this.#postChange(chat, row.pending)
        : this.#postStart(row, row.pending);
    }
    if (next?.isDropped === true) {
      await this.#letGo(next);
      return 'went';
    }
    if (isAsked(row)) {
      // Whatever has become of its group: before the person says yes nothing is sent or begun here.
      if (next === undefined) return 'nothing_left';
      if (await this.#isNotToday(next)) return 'went';
      throw new Waits('request');
    }
    if (row.status === null) {
      if (row.kind === 'own') {
        const isMine = row.isNew || (await this.#mayBeginAnew(row));
        if (!isMine) return 'nothing_left';
        return tryOf(await this.#begin(row, null));
      }
      if (next === undefined) {
        // The others write to keys this device does not have. Somebody it has said yes to need not wait.
        const isLeftOut = row.unopened !== null && row.notJoined !== null && row.isAccepted;
        if (!isLeftOut || !(await this.#mayBeginAnew(row))) return 'nothing_left';
        this.#mustPauseForPeriod(row);
        return tryOf(await this.#begin(row, null));
      }
      if (await this.#isNotToday(next)) return 'went';
      if (!row.isNew && !(await this.#mayBeginAnew(row))) throw new Waits('not_in');
      return tryOf(await this.#begin(row, next));
    }
    if (row.status.state === 'broken') {
      // In a group others are still in it: one of them takes this device in again.
      if (row.kind === 'group') throw new Waits('not_in');
      this.#mustPauseForPeriod(row);
      return tryOf(await this.#begin(row, null));
    }
    if (next !== undefined && (await this.#isNotToday(next))) return 'went';
    if (next?.sealed === null && (await this.#beginningBefore(row, next)) !== null) {
      throw new Waits('later');
    }
    const isRenewal = mayRenew && this.#isRenewalDue(row);
    if (next === undefined && !isRenewal && !row.wantsChange) return 'nothing_left';
    if (row.newestLists > row.lists) {
      const learned = await this.#lists.read(chat);
      if (learned === 'stopped') {
        await this.#stopFor(row, 'stopped');
        return 'went';
      }
      // Nothing is encrypted for a list that is not the newest: the server would send it back.
      if (learned === 'held') throw this.#withoutList(row.people);
    }
    // The server was asked. What it says next goes by the chat as it stands now.
    const now = this.#kept.chats.get(chat);
    if (now?.status == null || !isStill(row, now) || now.trouble !== null || now.pending !== null) {
      return 'read_first';
    }
    if (next?.sealed?.isBack === true) {
      const { period, epoch, isChangeNeeded } = now.status;
      const isOfNow = period === next.sealed.period && epoch === next.sealed.epoch;
      if (!isOfNow || isChangeNeeded) {
        await this.#notStored(next, { state: 'sending', refusal: null });
        return 'went';
      }
    }
    const isHeld = next?.sealed?.isBack === true && now.status.waitsFor.length > 0;
    if (next !== undefined && !isRenewal && !now.wantsChange && !isHeld) {
      const sent = await this.#sendOne(chat, next);
      if (sent !== 'not_now') return sent;
    }
    const status = await this.#kept.move(async () => {
      await this.#kept.open(chat);
      return this.#core.chats.status(chat, this.#host.now());
    });
    const [wait] = status.waitsFor;
    if (wait?.reason === 'lists_missing' && (await this.#lists.read(chat, true)) === 'held') {
      throw this.#withoutList(row.people);
    }
    if (wait !== undefined) throw new Waits(wait.reason, wait.account);
    if (status.needed !== null || isRenewal) return this.#change(status);
    if (next !== undefined && !now.wantsChange) {
      // The core goes on by itself once the lists are right again: nothing in the chat says so, and the
      // server may not have the chat any more.
      if (status.state !== now.status.state) {
        await this.#kept.still(now, (move) => {
          move.stands(chat, briefOf(status));
          return Promise.resolve();
        });
        return 'went';
      }
      // It could not be sealed, and nothing is asked for: a change of this very device stands in the queue,
      // and the answer that would have told of it was lost.
      await this.#readFirst(chat);
      return 'read_first';
    }
    await this.#kept.still(now, async (move) => {
      await this.#kept.open(chat);
      // Asked once more: a device may have come since.
      const { needed } = await this.#core.chats.status(chat, this.#host.now());
      if (needed === null) move.changeChat(chat, { wantsChange: false });
    });
    return 'went';
  }

  /**
   * When both begin a chat at the same moment, one of the two beginnings gives way, and its text comes over
   * into the chat of the other one. Until the server has answered it, nothing written later goes there:
   * it would stand above the earlier one. The same goes for what still waits in a chat the server names no
   * more, when it had lost one and has it again. The chat in question, or null.
   */
  async #beginningBefore(
    { chat, people, kind }: ChatRow,
    next: OutgoingRow | null,
  ): Promise<Uuid | null> {
    if (kind !== 'dm') return null;
    for (const one of this.#kept.chats.values()) {
      if (one.chat === chat || !isPair(one.people, people)) continue;
      const isBeginning = one.pending?.way === 'start';
      const isLeft = this.#unnamed.has(one.chat) && !this.#isFollowed(one.chat);
      if (!isBeginning && !isLeft) continue;
      const [first] = (await this.#kept.outgoing(one.chat)).filter(({ state }) => !isStuck(state));
      if (first === undefined) continue;
      if (next === null || first.time < next.time) return one.chat;
      if (first.time > next.time) continue;
      // Of two that are left only one waits for the other.
      if (isBeginning || first.message < next.message) return one.chat;
    }
    return null;
  }
  #withoutList(people: readonly Uuid[]): Waits {
    const { reason, account } = this.#lists.waitedFor(people);
    return new Waits(reason, account);
  }

  /**
   * Whether this device begins a new period of a chat it is not in, after a fresh start. While another own
   * device is in it, that one brings this one in.
   */
  async #mayBeginAnew({ chat, kind, outside }: ChatRow): Promise<boolean> {
    if (outside === null || kind === 'group') return false;
    const news = await this.#post.people(chat, 0);
    const { account, device } = this.#core.device;
    const inside = news?.people.find((one) => one.account === account)?.devices ?? [];
    const own = await this.#core.lists.own(this.#host.now());
    return !(own?.devices ?? []).some(
      (one) => one.device !== device && inside.includes(one.device),
    );
  }

  #isRenewalDue(row: ChatRow): boolean {
    const { chat, status, wantsRenewal, trouble, pending } = row;
    return (
      !this.#isEnough(row) &&
      wantsRenewal &&
      trouble === null &&
      pending === null &&
      status?.state === 'active' &&
      Math.max(status.renewAt, this.#noRenewalBefore.get(chat) ?? 0) <= this.#host.now()
    );
  }

  /**
   * A text of another day is not sent without a question. What goes all the same gets an id of today, for
   * the server takes no old one. True when something was done about it.
   */
  async #isNotToday(row: OutgoingRow): Promise<boolean> {
    const age = this.#host.now() - row.time;
    if (row.goesAgain !== undefined && row.sealed === null && age > CLIENT_PACE.newIdAfterSeconds) {
      await this.#kept.move(async (move) => {
        const now = await move.stillWaits(row);
        if (now !== null) await this.#letStand(move, now);
      });
      return true;
    }
    if (row.goesAgain === true && row.sealed === null) {
      // A server that was set back may have it in the chat it goes on with. Encrypted once more it would
      // use up a number there, and the other one would miss a text that never was.
      if (await this.#post.isStored(row.message)) {
        await this.#hasArrived(row);
        return true;
      }
      await this.#kept.move(async (move) => {
        const now = await move.stillWaits(row);
        if (now?.goesAgain === true) move.putOutgoing({ ...now, goesAgain: false });
      });
      return true;
    }
    const { askAgainAfterSeconds, heldBackSeconds, newIdAfterSeconds } = CLIENT_PACE;
    const isHeldBack = row.waitsFor?.reason === 'keys_later' && age <= heldBackSeconds;
    if (mayGo(row) || isHeldBack) {
      if (row.sealed !== null || age <= newIdAfterSeconds) return false;
      await this.#renew(row);
      return true;
    }
    if (age <= askAgainAfterSeconds) return false;
    if (row.sealed === null || !(await this.#post.isStored(row.message))) {
      await this.#notStored(row, { state: 'ask_again', refusal: null }, row.waitsFor);
      return true;
    }
    await this.#hasArrived(row);
    return true;
  }
  #hasArrived(was: OutgoingRow): Promise<void> {
    return this.#kept.move(async (move) => {
      const { message } = was;
      const now = await move.outgoing(message);
      // It was read in its place meanwhile, or was encrypted once more and is on its way again.
      if (now === null || !isSameEnvelope(now.sealed, was.sealed)) return;
      const { number } = now;
      // It stands in the queue, where this device reads its place.
      move.dropOutgoing(message);
      const text = await move.ownText(message);
      if (text === null) {
        // A word that takes a text back came into a period that is over: whoever has begun the next one may
        // never have read it. While it was on its way it was not said again.
        const period = move.chat(now.chat)?.status?.period;
        const isOver = period !== undefined && period !== was.sealed?.period;
        if (now.content.t === 'remove' && isOver) await this.#sayAgain(move, now.chat);
        return;
      }
      if (text.stood?.chat === text.chat && move.chat(text.chat)?.isOver === true) {
        // The server has it where it stood. It says so when another chat follows that one, and not before.
        const { isUnsure } = text.stood;
        this.#standsAgain(move, { ...text, letStandIn: text.chat }, number, isUnsure);
        return;
      }
      // It stands where the chat had come to. When the queue goes on and it was not there, nobody can say
      // that it was read. Unless this device has read it in this very chat before.
      const isUnsure = text.stoodIn?.includes(text.chat) === true ? null : 'place';
      this.#standsAgain(move, text, number, isUnsure);
    });
  }
  /**
   * The server goes by a newer epoch, and everything it gave was read: a change was kept back once, and
   * this device can follow no more. When the server has said so a few times the chat begins anew.
   */
  #hasLostChange(chat: Uuid, sent: OutgoingRow): Promise<boolean> {
    return this.#kept.move(async (move) => {
      const row = await move.stillWaits(sent);
      const { status = null } = move.chat(chat) ?? {};
      if (row === null || row.sealed === null || status === null) return false;
      const { sealed } = row;
      const overs = (sealed.overs ?? 0) + 1;
      const isLost = overs >= CLIENT_PACE.refusalsInARow;
      move.putOutgoing({ ...row, sealed: isLost ? null : { ...sealed, isBack: true, overs } });
      if (!isLost) return false;
      await this.#kept.open(chat);
      const now = this.#host.now();
      const broken = move.took(await this.#core.chats.skip(chat, status.place, true, now));
      move.changeChat(chat, { status: broken.status });
      return true;
    });
  }
  /** A text of a deleted chat that may have arrived. If it has not, its number is free, and nobody misses it. */
  async #letGo(row: OutgoingRow): Promise<void> {
    if (row.sealed !== null && !(await this.#post.isStored(row.message))) {
      await this.#notStored(row, { state: 'sending', refusal: null });
    }
    await this.#kept.move(async (move) => {
      const now = await move.outgoing(row.message);
      if (now?.isDropped === true) move.dropOutgoing(row.message);
    });
  }
  /** The same words as a text of now. Only while nothing of it has left this device. */
  #renew(was: OutgoingRow): Promise<void> {
    return this.#kept.move(async (move) => {
      const row = await move.stillWaits(was);
      if (row === null) return;
      const { chat, message: old, number } = row;
      const time = this.#host.now();
      const message = this.#host.newMessageId();
      const text = await move.ownText(old);
      move.dropOutgoing(old);
      move.putOutgoing({ ...row, message, time, isWanted: false });
      if (text !== null) {
        move.put('texts', old, chat, 0, null);
        move.putText({ ...text, key: message, message, time }, UNPLACED + number);
      }
      for (const later of await this.#kept.outgoing(chat)) {
        if (later.replyTo !== old || later.sealed !== null) continue;
        move.putOutgoing({ ...later, replyTo: message, replyMark: null });
        const answer = await move.ownText(later.message);
        if (answer !== null) {
          move.putText({ ...answer, replyTo: message, replyMark: null }, UNPLACED + later.number);
        }
      }
    });
  }

  /** `not_now`: the chat asks for something else first. */
  async #sendOne(chat: Uuid, next: OutgoingRow): Promise<'went' | 'read_first' | 'not_now'> {
    // The same envelope until an answer came: whatever happens, no key is used for two texts.
    const wasBack = next.sealed?.isBack === true;
    const mayBeThere = next.sealed !== null && !wasBack;
    const sealed = await this.#kept.move(async (move) => {
      // The person may have discarded it since.
      const now = await move.stillWaits(next);
      if (now === null || now.isDropped) return 'gone';
      const lists = move.chat(chat)?.lists ?? 0;
      if (now.sealed !== null) {
        if (now.sealed.isBack !== true) return now.sealed;
        // It leaves once more. Until there is an answer nobody can say again that it has not arrived.
        const again = { ...now.sealed, isBack: false, lists };
        move.putOutgoing({ ...now, sealed: again });
        return again;
      }
      await this.#kept.open(chat);
      const reader = await move.otherIn(chat, this.#host.now());
      if (await this.#isForOther(move, now, reader)) return 'gone';
      const named = await this.#named(move, now);
      const text = await this.#seal(named).catch((error: unknown) => {
        if (error instanceof ProtectedError && stepAfter(error.code) === 'wait') return null;
        if (error instanceof ProtectedError && error.code === 'malformed') return 'malformed';
        if (error instanceof NotForThem) return WRONG_PERSON;
        throw error;
      });
      if (text === null) return null;
      if (text === 'malformed' || text === WRONG_PERSON) return text;
      return this.#keepSealed(move, named, move.took(text), lists);
    });
    if (sealed === null) return 'not_now';
    if (sealed === 'gone') return 'went';
    if (sealed === 'malformed' || sealed === WRONG_PERSON) {
      // It never leaves, whatever comes. The ones behind it are not held up by it.
      await this.#notStored(next, { state: 'refused', refusal: sealed });
      return 'went';
    }
    const sent = { ...next, sealed };
    let place: number;
    try {
      ({ place } = await this.#post.text(chat, sealed));
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      if (error.code === 'read_first') {
        const before = this.#standsOf(chat);
        await this.#sentBack(sent);
        await this.#readFirst(chat);
        await this.#nothingNewer(chat, error, sealed.lists);
        // Nothing here is another thing than it was, so the same question gets the same answer.
        if (this.#standsOf(chat) !== before) return 'read_first';
        const isOver = error.said === 'epoch_over' || error.said === 'period_over';
        if (isOver && (await this.#hasLostChange(chat, sent))) return 'went';
        if (wasBack) throw new Waits('later');
        return 'read_first';
      }
      if (error.code === 'refused') {
        const { reason, route } = error;
        this.lastRefusal = { chat, route, reason };
        // The server had the chat when this text left before, and may have taken it: it was lost since.
        if (reason === 'not_found' && mayBeThere) this.#stands.delete(chat);
        const age = this.#host.now() - next.time;
        if (reason === 'id_out_of_window' && age > CLIENT_PACE.newIdAfterSeconds) {
          // Its time ran out on the way. With an id of today it is another try.
          const state = mayGo(next) ? 'sending' : 'ask_again';
          await this.#notStored(sent, { state, refusal: null });
        } else if (reason === 'not_found' && this.#isGone(this.#kept.chats.get(chat))) {
          // A request that is over, or somebody is blocked. A new chat tells, and the text goes with it.
          // An answer may have been lost before: what the server has does not go a second time.
          const lost = this.#kept.chats.get(chat);
          if (await this.#post.isStored(sent.message)) await this.#hasArrived(sent);
          else await this.#notStored(sent, { state: 'sending', refusal: null });
          if (lost !== undefined) await this.#isOver(lost);
        } else if (reason === NOT_ACCEPTED) {
          // The other one was faster and asks now. Nobody has refused this text: the next round finds the
          // request, and it goes when the person accepts that.
          await this.#sentBack(sent);
          await this.#isNotAccepted(chat);
          throw new Waits('later');
        } else {
          this.#stands.delete(chat);
          await this.#notStored(sent, { state: 'refused', refusal: reason });
        }
        return 'went';
      }
      throw error;
    }
    this.#stands.delete(chat);
    await this.#stored(chat, place, next, sealed);
    return 'went';
  }

  /**
   * What it answers or takes back is called what it is called now: that text was encrypted before this one.
   * What was noted when this one was written counts only where that text is not here any more.
   */
  async #named(move: Move, row: OutgoingRow): Promise<OutgoingRow> {
    const { chat, replyTo, content } = row;
    if (content.t === 'remove') {
      const self = [this.#core.device.account];
      const known = await this.#markOf(move, chat, content.message, self);
      const mark = known === undefined ? (content.mark ?? null) : known;
      return { ...row, content: { ...content, mark } };
    }
    if (replyTo === null) return row;
    const known = await this.#markOf(move, chat, replyTo);
    return { ...row, replyMark: known === undefined ? (row.replyMark ?? null) : known };
  }

  /** The one way out. Whatever has led here: it is encrypted for whom it was written, or not at all. */
  async #seal(row: OutgoingRow): Promise<SealedText> {
    const { chat, message, time, replyTo, replyMark = null, content, files, writtenFor } = row;
    const { binding } = await this.#core.chats.status(chat, this.#host.now());
    if (!isGroupFor(binding, writtenFor, this.#core.device.account)) {
      throw new NotForThem();
    }
    return this.#core.chats.seal({ chat, message, time, replyTo, replyMark, content, files });
  }
  async #keepSealed(
    move: Move,
    row: OutgoingRow,
    text: SealedText,
    lists: number,
  ): Promise<OutgoingText> {
    const { message, period, epoch, envelope, sendNumber, removeHash, removeToken, mark } = text;
    const { uploads } = row;
    const sealed = { message, period, epoch, envelope, sendNumber, removeHash, lists, uploads };
    move.putOutgoing({ ...row, state: 'sending', waitsFor: null, sealed });
    const shown = await move.ownText(message);
    if (shown !== null) {
      const sealedFor = await move.otherIn(row.chat, this.#host.now());
      const { replyMark = null } = row;
      const named = { ...withMark(shown, mark), replyMark };
      const text = { ...shown, ...named, removeToken, sealedFor, isUnsure: null };
      move.putText(text, UNPLACED + row.number);
    }
    return sealed;
  }

  /** The server has it. When nothing stands between, its place is read here and now. */
  async #stored(chat: Uuid, place: number, row: OutgoingRow, sealed: OutgoingText): Promise<void> {
    // It goes on: when the server wants a pause now, it is a short one again.
    this.#failures = 0;
    if (this.#isAnswered()) this.#wantRound();
    const before = this.#kept.chats.get(chat)?.read;
    const known = this.#kept.chats.get(chat)?.status?.place ?? 0;
    const text = (await this.#kept.get('texts', row.message)) as TextRow | null;
    const isNext = place === known + 1;
    if (!isNext && text?.place !== place) {
      const isEmpty = place <= known && (await this.#isEmpty(chat, place));
      if (!isEmpty) {
        // Something stands before it that was not read yet, or that place was read and held another thing.
        // Where the text stands the queue will tell.
        await this.#hasArrived(row);
        this.#wantRound();
        return;
      }
    }
    const halt = await this.#kept.move(async (move) => {
      await this.#kept.open(chat);
      const text = await move.ownText(row.message);
      if (text === null) move.dropOutgoing(row.message);
      // The place counts in this chat alone.
      else if (text.chat !== chat) return null;
      else this.#reader.placed(move, text, place);
      if (move.chat(chat)?.status?.place !== place - 1) return null;
      return this.#reader.place(move, chat, {
        type: 'envelope',
        kind: 'text',
        place,
        at: row.time,
        period: sealed.period,
        epoch: sealed.epoch,
        message: row.message,
        bytes: sealed.envelope,
      });
    });
    // Whatever it was, the next round meets it again in its order.
    if (halt !== null) this.#wantRound();
    // An answer says as well that the person has read what it answers.
    const isTold = this.#kept.chats.get(chat)?.read === before;
    if (row.content.t === 'remove' || !isTold) void this.#guarded(() => this.#errands.run());
    this.#reportLater();
  }

  /** Nothing was read from that place, and a line says so. */
  async #isEmpty(chat: Uuid, place: number): Promise<boolean> {
    const lines = await this.#kept.lines(chat, { after: place - 1, before: place + 0.1 });
    return lines.some(({ line }) => line.type === 'missing' && line.place === place);
  }
  /**
   * The server does not take an envelope now. As long as the chat has the same keys the same one goes
   * again: so many encryptions fit into one epoch.
   */
  #sentBack(sent: OutgoingRow & { sealed: OutgoingText }): Promise<void> {
    return this.#kept.move(async (move) => {
      const now = await move.stillWaits(sent);
      if (now?.sealed != null)
        move.putOutgoing({ ...now, sealed: { ...now.sealed, isBack: true } });
    });
  }
  /** The server said no to an envelope. The next one of this text is a new one. */
  #notStored(
    row: OutgoingRow,
    outcome: { state: 'sending' | 'refused' | 'ask_again'; refusal: string | null },
    waitsFor: OutgoingRow['waitsFor'] = null,
  ): Promise<void> {
    return this.#kept.move(async (move) => {
      // Read in its place meanwhile: then the no was about another try, and its number is used.
      const now = await move.stillWaits(row);
      if (now === null) return;
      if (now.sealed !== null) {
        await this.#kept.open(now.chat);
        move.took(await this.#core.chats.unsent(now.chat, now.message));
      }
      if (now.isDropped) {
        move.dropOutgoing(now.message);
        this.#reader.forgetDropped(move, now.message);
      } else if (now.goesAgain !== undefined && outcome.state !== 'sending') {
        await this.#letStand(move, now);
      } else move.putOutgoing({ ...now, ...outcome, waitsFor, sealed: null });
    });
  }
  /**
   * One that was to go once more did not. It was sent before, and may not have been read. `isEnd`: it was
   * no end of the chat after all, so nothing is another thing than it was.
   */
  async #letStand(move: Move, { message, number }: OutgoingRow, isEnd = true): Promise<void> {
    move.dropOutgoing(message);
    const text = await move.ownText(message);
    if (text === null) return;
    const isUnsure = isEnd ? 'end' : (text.stood?.isUnsure ?? null);
    this.#standsAgain(move, { ...text, letStandIn: text.chat }, number, isUnsure);
  }
  /** Where it stood before, or below all that this device has read there. */
  #standsAgain(move: Move, text: TextRow, number: number, isUnsure: TextRow['isUnsure']): void {
    const { stood = null, chat } = text;
    const now = { ...text, state: 'sent' as const, isUnsure: isUnsure ?? null, stood: null };
    if (stood?.chat === chat) {
      const { place, contentHash, order } = stood;
      move.putText({ ...now, place, contentHash }, order);
      return;
    }
    const order = (move.chat(chat)?.status?.place ?? 0) + 0.4 + (number % 1_000) / 10_000;
    move.putText(now, order);
  }
  /** What goes once more goes only to the identity it was written for. True: it does not go. */
  async #isForOther(move: Move, row: OutgoingRow, reader: Hash | null): Promise<boolean> {
    if (row.goesAgain === undefined) return false;
    const text = await move.ownText(row.message);
    if (text?.sealedFor == null || text.sealedFor === reader) return false;
    await this.#letStand(move, row);
    return true;
  }

  /** Notes why the texts of a chat stand still, for the screen. */
  async #letWait(chat: Uuid, { reason, account }: Waits): Promise<void> {
    await this.#kept.move(async (move) => {
      for (const row of await this.#kept.outgoing(chat)) {
        if (isStuck(row.state)) continue;
        if (row.waitsFor?.reason === reason && row.waitsFor.account === account) continue;
        const state = reason === 'offline' || reason === 'later' ? row.state : 'waiting';
        move.putOutgoing({ ...row, state, waitsFor: { reason, account } });
      }
    });
  }

  // The person's own devices

  get #own(): Uuid | null {
    return [...this.#kept.chats.values()].find(({ kind }) => kind === 'own')?.chat ?? null;
  }

  /** The code for a device the person uses already. It has to be asked for again when it runs out. */
  async showCode(): Promise<{ text: string; expiresAt: UnixSeconds }> {
    const code = await this.#devices.showCode();
    this.#askForAnswer();
    return code;
  }
  /** A frame says so as well. It may be lost, and somebody is looking at the code. */
  #askForAnswer(): void {
    const { codeUntil } = this.#devices;
    if (codeUntil === null || codeUntil < this.now() || this.#isClosed) return;
    this.#cancelAsk?.();
    this.#cancelAsk = this.#host.later(CLIENT_PACE.linkAskSeconds, () => {
      this.#cancelAsk = null;
      void this.sync();
    });
  }
  /** A frame of the server: a code was answered, or the devices of this person are others now. */
  heardDevices(): Promise<void> {
    this.#devices.doubt();
    return this.sync();
  }

  /** What the camera read. Shown to the person before anything is done. */
  async readCode(text: string): Promise<LinkRequestView> {
    await this.#mayAddDevice();
    const request = requestOf(text);
    if (request === null) throw new ProtectedError('malformed');
    const found = await this.#post.pairing(request);
    if (found === null || found.answer !== null) throw new ProtectedError('link_expired');
    return this.#core.link.read(text, found.offer, this.now());
  }
  /** "Connect", after the person has unlocked this device. */
  async connect(request: Uuid): Promise<void> {
    await this.#mayAddDevice();
    await this.#ownStep(async (move, own) => {
      const { entry, answer, ownChange, copy } = move.took(
        await this.#core.link.approve(request, this.now()),
      );
      const lists = move.chat(own)?.lists ?? 0;
      return { do: 'let_in', request, entry, answer, ownChange, copy, lists };
    });
    this.#wantRound();
    void this.sync();
  }
  async removeDevice(device: Uuid): Promise<void> {
    await this.#mustBeActive();
    if (device === this.#core.device.device) throw new ProtectedError('change_refused');
    // It is the person's wish, whoever is faster and however long the server lets nobody do it.
    await this.#kept.move((move) => {
      move.put('notes', `${LEAVING}/${device}`, LEAVING, 0, device);
      return Promise.resolve();
    });
    try {
      await this.#removeNow(device);
    } catch (error) {
      const own = this.#own;
      if (own !== null && isWaitAfterReturn(error)) {
        this.#noteRest('own_step', own, this.rests.putOff('own_step', own, error.afterSeconds));
      }
      if (!isLasting(error)) this.#wantRound();
      throw error;
    }
    this.#wantRound();
    void this.sync();
  }
  /** Those the person wants gone and that are there still: what stood in the way may be over. */
  async #removeWanted(): Promise<void> {
    for (const device of await this.#leaving()) {
      try {
        await this.#removeNow(device);
      } catch (error) {
        if (!isLasting(error)) throw error;
      }
    }
  }
  async #leaving(): Promise<Uuid[]> {
    return (await this.#kept.list('notes', LEAVING)).map(({ value }) => value as Uuid);
  }
  /**
   * The new keys name the front this device knows, and the server goes back to that one: what the device that
   * goes has written since would be lost with it. Whatever fails here keeps nobody on the list.
   */
  async #seeCopy(): Promise<void> {
    try {
      await this.#copying;
      await this.#archive.see();
    } catch {
      this.#archive.doubt();
    }
  }
  async #removeNow(device: Uuid): Promise<void> {
    const wantsNoMore = (): Promise<void> =>
      this.#kept.move((move) => {
        move.put('notes', `${LEAVING}/${device}`, '', 0, null);
        return Promise.resolve();
      });
    const isThere = async (): Promise<boolean> =>
      (await this.#core.lists.own(this.now()))?.devices.some((one) => one.device === device) ===
      true;
    await this.#seeCopy();
    try {
      await this.#ownStep(async (move) => {
        const { entry, copy } = move.took(
          await this.#touch.sign((touch) => this.#core.lists.remove(device, this.now(), touch)),
        );
        return { do: 'remove', entry, copy };
      }, isThere);
      await this.#touch.letGo();
      await wantsNoMore();
    } catch (error) {
      // A no is a no: the person hears it, and presses again if they still want it.
      if (isLasting(error)) await wantsNoMore();
      throw error;
    }
  }
  /** Nothing of the list is changed before that hour is over. */
  async #notingTheHour<T>(work: () => Promise<T>): Promise<T> {
    try {
      const done = await work();
      this.#changesFrom = null;
      return done;
    } catch (error) {
      if (isWaitAfterReturn(error)) {
        this.#changesFrom = this.now() + (error.afterSeconds ?? CLIENT_PACE.namedPauseSeconds);
      }
      throw error;
    }
  }
  async #mustBeActive(): Promise<void> {
    if (!(await this.#devices.ready()) || this.#devices.state !== 'active') {
      throw new ProtectedError('device_not_active');
    }
  }
  /** Nothing is added to a list of which there are two versions. */
  async #mayAddDevice(): Promise<void> {
    await this.#mustBeActive();
    if (this.#devices.isListForged) throw new ProtectedError('own_list_fraud');
  }

  /** What this person's devices are, and when each was there. The latter only with a connection. */
  async devices(): Promise<{
    list: ListView | null;
    lastSeen: readonly { device: Uuid; on: string | null }[];
    names: ReadonlyMap<Uuid, string>;
    leaving: readonly Uuid[];
  }> {
    if (this.#devices.state === 'active') {
      this.#devices.doubt();
      await this.#devices.ready().catch((error: unknown) => {
        if (!(error instanceof PostError)) throw error;
      });
    }
    return { ...(await this.#ownDevices()), lastSeen: this.#devices.lastSeen };
  }
  async #ownDevices(): Promise<{
    list: ListView | null;
    names: ReadonlyMap<Uuid, string>;
    leaving: readonly Uuid[];
  }> {
    return {
      list: await this.#core.lists.own(this.now()),
      leaving: await this.#leaving(),
      names: await this.#deviceNames(),
    };
  }
  async #deviceNames(): Promise<ReadonlyMap<Uuid, string>> {
    const names = await this.#kept.list('notes', NAMES);
    return new Map([
      ...names.map(({ value }) => value as [Uuid, string]),
      [this.#core.device.device, this.#host.deviceName],
    ]);
  }

  // The sealed copy, and the passkeys that open it

  /**
   * Puts a passkey onto the list and sees it open the copy. The page has just proved it to the server, with this
   * very touch. `opens` false: it did not open what the server gave back, and `checkPasskey` with another touch says
   * whether it does. The secret is in the core alone, and not longer than this takes. A device that is new on
   * the list fails with `passkey_needed`, unless one that is on it was touched before (`checkPasskey`).
   */
  async addPasskey(secret: PasskeySecret): Promise<PasskeyCheck> {
    await this.#mayAddDevice();
    const held = await holdSecret(this.#core.recovery, secret, this.now());
    try {
      const added: { passkey: Uuid | null } = { passkey: null };
      await this.#ownStep(async (move) => {
        const made = move.took(
          await this.#touch.sign((touch) => this.#core.recovery.create(held, this.now(), touch)),
        );
        added.passkey = made.passkey.device;
        return { do: 'passkey', entry: made.entry, copy: made.copy, passkey: made.passkey };
      });
      await this.#touch.letGo();
      const { passkey, opens } = await this.#archive.check(held);
      return { passkey: added.passkey, opens: opens && passkey === added.passkey };
    } finally {
      await this.#core.recovery.letGo(held);
      this.#wantRound();
    }
  }
  /**
   * A passkey of the list that the page has just proved to the server, with this very touch: whether it opens
   * the copy. For two minutes it also stands beside this device for one change that takes a touch: removing a
   * device that was there first, removing a passkey, or adding one.
   */
  async checkPasskey(secret: PasskeySecret): Promise<PasskeyCheck> {
    await this.#mustBeActive();
    const checked = await this.#touch.take(secret);
    if (checked.opens) this.#wantRound();
    return checked;
  }
  /**
   * Takes a passkey off the list, after the touch of any that is on it. Only one that a later device added goes
   * without. With the last one there is no copy any more.
   */
  async removePasskey(passkey: Uuid): Promise<void> {
    await this.#mustBeActive();
    const isThere = async (): Promise<boolean> =>
      (await this.#core.recovery.state(this.now())).passkeys.some(
        ({ device }) => device === passkey,
      );
    await this.#seeCopy();
    await this.#ownStep(async (move) => {
      const { entry, copy } = move.took(
        await this.#touch.sign((touch) => this.#core.recovery.remove(passkey, this.now(), touch)),
      );
      return { do: 'remove', entry, copy, off: passkey };
    }, isThere);
    await this.#touch.letGo();
    this.#archive.doubt();
    this.#wantRound();
  }
  /**
   * Comes back with a passkey that the page has just proved to the server, with this very touch. The people and
   * the chats are there when it is done, and the texts come by themselves, the newest first. `gone`: the device
   * whose place this one takes, when the person has chosen it. The answer names the passkey.
   */
  async comeBack(secret: PasskeySecret, gone: Uuid | null): Promise<Uuid | null> {
    const held = await holdSecret(this.#core.recovery, secret, this.now());
    try {
      await this.#devices.comeBack(held, gone);
    } finally {
      await this.#core.recovery.letGo(held);
    }
    await this.sync();
    void this.#copy();
    return this.#passkeyOfReturn();
  }
  /** The one that put this device on the list. */
  async #passkeyOfReturn(): Promise<Uuid | null> {
    const { passkeys } = await this.#core.recovery.state(this.now());
    const devices = (await this.#core.lists.own(this.now()))?.devices ?? [];
    const by = devices.find(({ device }) => device === this.#core.device.device)?.addedBy;
    return passkeys.some(({ device }) => device === by) ? (by ?? null) : null;
  }
  /** "Done", after the person has looked at the devices and the passkeys on the list. */
  async settleReturn(): Promise<void> {
    await this.#devices.settleReturn();
    await this.#tellOfOwn();
  }
  /** "Try again": the key and the front are looked at anew, and what did not open is tried once more. */
  async seeCopy(): Promise<void> {
    await this.#mustBeActive();
    await this.#copying;
    this.#archive.doubt();
    this.rests.went('copy', this.#core.device.account);
    await this.#copy();
  }
  /** Until when this device alone changes the list, and the passkey it came back with. Null after "Done". */
  async returned(): Promise<{ until: UnixSeconds; passkey: Uuid | null } | null> {
    const { returned } = this.#devices;
    return returned && { until: returned.until, passkey: await this.#passkeyOfReturn() };
  }
  /** The passkey that is being taken off: the server has not said yes yet. */
  async leavingPasskey(): Promise<Uuid | null> {
    const step = (await this.#kept.get('notes', OWN_STEP)) as OwnStep | null;
    return step?.do === 'remove' ? (step.off ?? null) : null;
  }
  /** What a screen shows of the own devices and of the copy has changed: each page is told once. */
  async #tellOfOwn(): Promise<void> {
    if (this.#isClosed) return;
    const { list, leaving, names } = await this.#ownDevices();
    const copy = await this.copy();
    const going = await this.leavingPasskey();
    const { returned } = this.#devices;
    const now = {
      devices: JSON.stringify([list?.identity, list?.number, leaving, [...names], returned]),
      copy: JSON.stringify([copy, going]),
    };
    const before = this.#toldOfOwn;
    this.#toldOfOwn = now;
    for (const type of ['devices', 'copy'] as const) {
      if (before !== null && before[type] !== now[type]) this.#onNews({ type });
    }
  }
  /** What the application shows of the copy and the passkeys. */
  copy(): Promise<ArchiveView> {
    return this.#archive.view();
  }

  /**
   * Changes the own list, one step at a time: signed and stored, then sent. The server takes a step whole
   * or not at all, and what it says of the list decides when an answer is lost.
   *
   * One number of a list has one entry: whoever signs two, for whatever reason, stands there as somebody
   * whose list was forged. So the same bytes go again until the server has answered, and one it has
   * refused is given up only when the person asks for something once more.
   */
  async #ownStep(
    sign: (move: Move, own: Uuid) => Promise<SignedStep>,
    isWanted: () => Promise<boolean> = () => Promise.resolve(true),
  ): Promise<void> {
    const own = this.#own;
    if (own === null) throw new ProtectedError('device_not_active');
    const work = async (): Promise<void> => {
      await this.#settleStep(own).catch((error: unknown) => {
        if (!isRefused(error)) throw error;
      });
      for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
        // Keys of the own group that are on their way go first.
        await this.#work(own, false);
        const { lists = 0, newestLists = 0 } = this.#kept.chats.get(own) ?? {};
        if (newestLists > lists) await this.#lists.read(own);
        if (!(await isWanted())) return;
        const step = await this.#kept.move(async (move): Promise<OwnStep> => {
          // Whoever came back beside another device waits for it to be let in, and may change the list before.
          if (move.chat(own)?.status != null) await this.#kept.open(own);
          await this.#giveUpRefused(move);
          const list = await this.#core.lists.own(this.now());
          const signed = { ...(await sign(move, own)), expected: list?.number ?? 0 };
          move.put('notes', OWN_STEP, '', 0, signed);
          return signed;
        });
        if (await this.#sendStep(own, step)) return;
      }
      throw new PostError('later');
    };
    await this.#notingTheHour(() => this.#inTurn(own, work));
  }
  /** A step from before the application ended, or one the server had no time for. */
  async #settleOwnStep(): Promise<void> {
    const own = this.#own;
    if (own === null || (await this.#kept.get('notes', OWN_STEP)) === null) return;
    await this.#inTurn(own, () => this.#settleStep(own));
  }
  /** Whether the step that is under way was taken. Throws while nobody can say. */
  async #settleStep(own: Uuid): Promise<boolean> {
    const step = (await this.#kept.get('notes', OWN_STEP)) as OwnStep | null;
    if (step === null) return false;
    return (await this.#lookForStep(own, step)) ?? this.#sendStep(own, step);
  }
  /** What the list says of a step: it is there, another one has its number, or (null) neither. */
  async #lookForStep(own: Uuid, step: OwnStep): Promise<boolean | null> {
    this.#devices.doubt();
    await this.#devices.ready();
    const taken = this.#devices.entries[step.expected];
    if (taken === undefined) return null;
    const isIt = isSame(taken, step.entry);
    if (isIt) await this.#tookStep(own, step, false);
    else await this.#dropStep(own, step, false);
    return isIt;
  }
  /** True: taken. False: another device was faster. It throws when it was refused, or goes again later. */
  async #sendStep(own: Uuid, first: OwnStep): Promise<boolean> {
    let step = first;
    for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
      try {
        if (step.do === 'let_in') await this.#post.letIn(step.request, step);
        else await this.#post.entry(step.entry, step.expected, step);
      } catch (error) {
        if (!(error instanceof PostError)) throw error;
        if (error.code === 'refused') await this.#dropStep(own, step, true);
        if (error.code !== 'no_answer' && error.code !== 'read_first') throw error;
        const found = await this.#lookForStep(own, step);
        if (found !== null) return found;
        if (error.code === 'no_answer') continue;
        // The list is what it was: another change of the own group came first.
        await this.#readFirst(own);
        if (step.do === 'let_in') step = await this.#makeAgain(own, step);
        continue;
      }
      await this.#tookStep(own, step, true);
      return true;
    }
    throw new PostError('later');
  }
  /** The same entry, with a change of the own group as it is now. */
  async #makeAgain(own: Uuid, step: OwnStep & { do: 'let_in' }): Promise<OwnStep> {
    try {
      return await this.#kept.move(async (move) => {
        await this.#kept.open(own);
        move.took(await this.#core.chats.dropped(own, this.#attemptOf(step.ownChange)));
        const { entry, answer, ownChange, copy } = move.took(
          await this.#core.link.approve(step.request, this.now()),
        );
        const lists = move.chat(own)?.lists ?? 0;
        const again = { ...step, entry, answer, ownChange, copy, lists };
        move.put('notes', OWN_STEP, '', 0, again);
        return again;
      });
    } catch (error) {
      // The time of the code is over, or the application was closed since: nobody answers it any more.
      if (error instanceof ProtectedError) await this.#dropStep(own, step, true);
      throw error;
    }
  }
  /** `isRefused`: its number is still free, and the core signs nothing else for it unless it is told to. */
  #dropStep(own: Uuid, step: OwnStep, isRefused: boolean): Promise<void> {
    return this.#kept.move(async (move) => {
      if (!(await isStep(move, step))) return;
      move.put('notes', OWN_STEP, '', 0, null);
      const { entry, expected } = step;
      if (isRefused) move.put('notes', REFUSED_STEP, '', 0, { entry, expected });
      if (step.do !== 'let_in') return;
      await this.#kept.open(own);
      move.took(await this.#core.chats.dropped(own, this.#attemptOf(step.ownChange)));
    });
  }
  /** The person asks once more after a no. Never by itself: "refused" is only the word of the server. */
  async #giveUpRefused(move: Move): Promise<void> {
    const refused = (await move.get('notes', REFUSED_STEP)) as RefusedStep | null;
    if (refused === null) return;
    move.put('notes', REFUSED_STEP, '', 0, null);
    const list = await this.#core.lists.own(this.now());
    if (list?.number !== refused.expected) return;
    try {
      move.took(await this.#core.lists.release(refused.entry));
    } catch (error) {
      // One of a version before, of which the core knows nothing.
      if (!(error instanceof ProtectedError) || error.code !== 'list_invalid') throw error;
    }
  }
  /** `isNews`: this device has not read it in its list yet. */
  async #tookStep(own: Uuid, step: OwnStep, isNews: boolean): Promise<void> {
    await this.#kept.move(async (move) => {
      if (!(await isStep(move, step))) return;
      if (isNews) move.took(await this.#core.lists.accepted(step.entry));
      move.put('notes', OWN_STEP, '', 0, null);
      if (step.do === 'remove') this.#bringUpToDate(move);
      if (step.do !== 'let_in') return;
      // The new device waits for these words.
      const before = await this.#kept.outgoing(own);
      const number = before.at(-1)?.number ?? 0;
      const chats = [...this.#kept.chats.values()].filter(({ kind }) => kind !== 'own').length;
      // Whom this person has accepted already does not ask on the new device.
      const open = [...this.#kept.chats.values()].filter(
        (row) => row.kind === 'dm' && row.status !== null && !row.waitsForYes && !row.isOver,
      );
      const words = [
        this.#nameWord(),
        ...open.flatMap((row) => {
          const person = this.#otherOf(row);
          return person === null ? [] : [acceptedNote(row, person)];
        }),
        { t: 'own_summary', contacts: 0, chats } as const,
      ];
      for (const [at, word] of words.entries()) {
        await this.#tellOwn(move, own, word, number + 1 + at);
      }
    });
    if (step.do !== 'let_in') return;
    try {
      await this.#readFirst(own);
    } catch (error) {
      // The device is in. What it needs is told with the next round.
      if (!(error instanceof PostError)) throw error;
      this.#retryLater(error.afterSeconds);
    }
  }
  #nameWord(): ProtectedContent {
    const { device } = this.#core.device;
    return { t: 'own_device', device, name: this.#host.deviceName };
  }
  #tellOwn(move: Move, chat: Uuid, content: ProtectedContent, number: number): Promise<void> {
    return this.#put(move, { chat, message: this.#host.newMessageId(), content }, number);
  }
  /** Every chat is brought to the own list, although nobody writes. */
  #bringUpToDate(move: Move): void {
    for (const { chat, status } of this.#kept.chats.values()) {
      if (status !== null) move.changeChat(chat, { wantsChange: true });
    }
  }

  /** What another device of this person says, in the own group. */
  async #ownWord(move: Move, { content, from }: OpenedText): Promise<void> {
    const word = readOwnWord(content);
    const self = this.#core.device.device;
    const own = this.#own;
    if (word === null || own === null || from.device === self) return;
    if (word.t === 'own_summary') {
      if (this.#devices.state !== 'waiting') return;
      this.#devices.state = 'active';
      await this.#tellOwn(move, own, this.#nameWord(), 1);
      this.#wantRound();
      return;
    }
    if (word.t === 'own_chat') {
      const { chat } = this.#kept.placeOf(word.chat, 0);
      // The word may be here before the chat is.
      const people = [this.#core.device.account, word.person];
      if (move.chat(chat) === null) move.putChat({ ...newChat(chat, 'dm'), people });
      const row = move.chat(chat);
      // The server may have given that id to a chat with somebody else.
      if (row?.kind !== 'dm' || !isPair(row.people, people)) return;
      move.changeChat(chat, { isAccepted: true });
      this.#wantRound();
      return;
    }
    if (word.t === 'own_cleared') {
      const { chat, place } = this.#kept.placeOf(word.chat, word.place);
      const row = move.chat(chat);
      if (row?.kind !== 'dm') return;
      // What stood in a chat that another one has followed is above all that will come.
      if (place < 0) await this.#reader.clear(move, chat, place, false);
      else {
        move.changeChat(chat, { clearTo: Math.max(row.clearTo ?? 0, place) });
        await this.#reader.clearDue(move, chat);
      }
      return;
    }
    if (word.device !== from.device) return;
    const key = `${NAMES}/${word.device}`;
    const isNew = (await this.#kept.get('notes', key)) === null;
    move.put('notes', key, NAMES, 0, [word.device, word.name]);
    const devices = (await this.#core.lists.own(this.now()))?.devices ?? [];
    const at = devices.findIndex(({ device }) => device === word.device);
    const added = devices[at];
    if (added === undefined) return;
    // One that came back with a passkey was let in by nobody, and any other device brings it in.
    const cameBack = !devices.some(
      ({ device }) => device === added.addedBy && device !== added.device,
    );
    if (added.addedBy === self || (cameBack && isNew)) {
      // It is here, and has left packages. Whoever let it in brings it into the chats.
      this.#bringUpToDate(move);
    }
    if (
      added.addedBy !== self &&
      isNew &&
      at > devices.findIndex(({ device }) => device === self)
    ) {
      // It has not heard this one's name yet; whoever let it in has told theirs.
      const before = await this.#kept.outgoing(own);
      await this.#tellOwn(move, own, this.#nameWord(), (before.at(-1)?.number ?? 0) + 1);
    }
    this.#wantRound();
  }

  // Changes

  /** Brings the group to the lists of its people, or gives it new keys. */
  async #change({ chat, needed, period, epoch }: ChatStatus): Promise<'went'> {
    const adding = needed?.add.slice(0, PROTECTED_LIMITS.addPerChange) ?? [];
    const remove = needed?.remove ?? [];
    if (adding.length + remove.length + (needed?.roster.length ?? 0) > 0) this.#mustPause(chat);
    const add = await this.#packages(chat, chat, adding);
    const missing = adding.filter(({ device }) => !add.some((one) => one.device === device));
    await this.#kept
      .move(async (move) => {
        const row = move.chat(chat);
        if (row?.status == null || row.pending !== null) return;
        await this.#kept.open(chat);
        const now = this.#host.now();
        const is = await this.#core.chats.status(chat, now);
        // The packages stay with the chat, and the next step looks at what it needs now.
        const isAnother = JSON.stringify(is.needed) !== JSON.stringify(needed);
        if (is.period !== period || is.epoch !== epoch || isAnother) return;
        if (missing.length > 0) {
          // Texts go on without them. They are taken in once they have left a package.
          const { status } = move.took(
            await this.#core.chats.absent(chat, [...is.absent, ...missing], now),
          );
          move.stands(chat, status);
          if (add.length + remove.length + (needed?.roster.length ?? 0) === 0) return;
        }
        const roster = needed?.roster ?? [];
        const { prepared } = move.took(
          await this.#core.chats.change({ chat, add, remove, roster, now }).catch(asUnusable),
        );
        const { lists = 0, status } = move.chat(chat) ?? {};
        const behind = status?.place ?? 0;
        move.changeChat(chat, { pending: { way: 'change', prepared, lists, behind } });
      })
      .catch((error: unknown) => this.#unlessUnusable(chat, error));
    return 'went';
  }

  async #postChange(
    chat: Uuid,
    pending: Extract<OutgoingChange, { way: 'change' }>,
  ): Promise<'went' | 'read_first'> {
    const { prepared, lists, behind } = pending;
    let place: number | null = null;
    let refusal = new PostError('refused', null, null, 'POST /chat-queues/{id}/changes');
    try {
      ({ place } = await this.#post.change(chat, prepared, lists));
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      const isPutOff = prepared.isRenewal && error.code === 'later';
      if (!isPutOff && error.code !== 'read_first' && error.code !== 'refused') throw error;
      refusal = error;
    }
    if (place === (this.#kept.chats.get(chat)?.status?.place ?? 0) + 1) {
      // It was taken right behind the last place read: nothing has to be fetched for it.
      const { period, epoch, change: bytes } = prepared;
      const at = this.#host.now();
      await this.#read(chat, [
        { type: 'envelope', kind: 'change', place, at, period, epoch, message: null, bytes },
      ]);
      this.#reportLater();
    } else await this.#readFirst(chat);
    await this.#nothingNewer(chat, refusal, lists);
    const row = this.#kept.chats.get(chat);
    if (row === undefined || !isSamePending(row.pending, pending)) {
      this.#stands.delete(chat);
      return 'went';
    }
    // It may stand further on, where nothing was read yet: behind a text of a newer version, which is read
    // after the update, or behind more than is fetched at once. Then it has counted for the others.
    const read = row.status?.place ?? 0;
    if (row.trouble === 'update' && (place ?? Infinity) > read) throw new Waits('update');
    if (place !== null && place > read && (this.#heads.get(chat) ?? 0) > read) return 'read_first';
    // It is not in the queue: another change came first, and this one never counts.
    const drop = async (move: Move): Promise<void> => {
      if (!isSamePending(move.chat(chat)?.pending ?? null, pending)) return;
      await this.#kept.open(chat);
      move.took(await this.#core.chats.dropped(chat, this.#attemptOf(prepared)));
      move.changeChat(chat, { pending: null });
    };
    // Something new to go by: the change is made anew at once.
    const isOvertaken = (row.status?.place ?? 0) > behind || knownLists(row) !== lists;
    const isUnknown = refusal.reason === 'not_found' && this.#isGone(row);
    if (!prepared.isRenewal && !isOvertaken && !isUnknown) {
      await this.#cameToNothing(chat, refusal, drop);
    }
    await this.#kept.move(drop);
    if (isUnknown) throw refusal;
    if (prepared.isRenewal) {
      // Enough others had their turn today, or something else came first. Nobody has to know, and no text
      // waits for it.
      const { renewalPutOffSeconds } = CLIENT_PACE;
      this.#noRenewalBefore.set(chat, this.#host.now() + renewalPutOffSeconds);
    }
    return 'read_first';
  }

  /** The server says that a list changed, and nothing newer came than what it was asked with. */
  async #nothingNewer(chat: Uuid, { said }: PostError, lists: number): Promise<void> {
    if (said !== 'list_changed' || this.#kept.chats.get(chat)?.lists !== lists) return;
    await this.#lists.read(chat, true, true);
  }

  /**
   * The server says that this person has not accepted who asks here. Either it has not heard of the yes, or
   * there was none. Nobody says it for them: then the chat asks once more.
   */
  #isNotAccepted(chat: Uuid): Promise<void> {
    return this.#kept.move(async (move) => {
      const row = move.chat(chat);
      if (row?.kind !== 'dm') return;
      if (row.isAccepted) {
        if (row.status === null) return;
        putErrand(move, { do: 'accept', chat });
        this.#wantRound();
        return;
      }
      // Who has a text of theirs there has begun it, or has been let in. No word of a server undoes that.
      const { account } = this.#core.device;
      const hasWritten = (await move.lines(chat)).some(
        ({ line }) =>
          line.type === 'text' && line.from.account === account && line.state !== 'sending',
      );
      if (!hasWritten && row.hasWritten !== true) move.changeChat(chat, { waitsForYes: true });
    });
  }

  /**
   * What the server did not take, or took and gave to nobody, although nothing else came first. It is
   * tried again after a pause, a few times in all, and that holds after the application was closed.
   * Never returns: it throws the wait, or the refusal when it was the last time.
   */
  async #cameToNothing(
    chat: Uuid,
    { route, reason }: PostError,
    also: (move: Move) => Promise<void> = () => Promise.resolve(),
  ): Promise<never> {
    this.lastRefusal = { chat, route, reason: reason ?? CHANGE_LOST };
    const { retrySeconds, refusalsInARow } = CLIENT_PACE;
    const [count, pause] = await this.#kept.move(async (move) => {
      await also(move);
      const row = move.chat(chat);
      if (reason === NOT_ACCEPTED && row?.isAccepted === true && row.status !== null) {
        // This person has said yes, and the server has not heard of it. It hears it now, and is asked again
        // at once; when that comes to nothing as well, less and less often. The text is not refused for it.
        putErrand(move, { do: 'accept', chat });
        const { count: before = 0, unheard = 0 } = this.#refusalsOf(row) ?? {};
        const rest = retrySeconds[Math.min(unheard, retrySeconds.length) - 1] ?? null;
        const notBefore = this.#host.now() + (rest ?? 0);
        move.changeChat(chat, { refusals: { count: before, unheard: unheard + 1, notBefore } });
        return [0, rest] as const;
      }
      const tries = ((row === null ? null : this.#refusalsOf(row))?.count ?? 0) + 1;
      const wait = retrySeconds[Math.min(tries, retrySeconds.length) - 1] ?? 0;
      move.changeChat(chat, { refusals: { count: tries, notBefore: this.#host.now() + wait } });
      return [tries, wait] as const;
    });
    if (pause === null) this.#wantRound();
    if (count < refusalsInARow) throw new Waits('later', null, pause);
    throw new PostError('refused', reason ?? CHANGE_LOST, null, route);
  }
  /** Of a chat the server lets not change nothing more is asked before the next text. */
  #isEnough(row: ChatRow): boolean {
    return (this.#refusalsOf(row)?.count ?? 0) >= CLIENT_PACE.refusalsInARow;
  }
  #refusalsOf({ refusals }: Pick<ChatRow, 'refusals'>): ChatRow['refusals'] {
    if (refusals === null) return null;
    const { refusalsLastSeconds, retrySeconds } = CLIENT_PACE;
    const age = this.#host.now() - refusals.notBefore;
    return age > refusalsLastSeconds || -age > Math.max(...retrySeconds) ? null : refusals;
  }
  #periodsOf({ periods = null }: ChatRow): { count: number; notBefore: UnixSeconds } | null {
    if (periods === null) return null;
    const { periodSeconds, periodsLastSeconds } = CLIENT_PACE;
    const age = this.#host.now() - periods.notBefore;
    return age > periodsLastSeconds || -age > Math.max(...periodSeconds) ? null : periods;
  }
  #mustPauseForPeriod(row: ChatRow): void {
    const pause = (this.#periodsOf(row)?.notBefore ?? 0) - this.#host.now();
    if (pause > 0) throw new Waits('later', null, pause);
  }
  /** Its invitation did not open here, and not by one bad answer: it was tried again after a rest. */
  #isShutOut({ chat, kind, status, trouble, unopened }: ChatRow): boolean {
    const isOut = kind === 'dm' && status === null && trouble === 'not_in' && unopened !== null;
    return isOut && this.rests.isSaid(chat);
  }
  /**
   * The way into a chat whose invitation does not open: a period of this device's own after that one, and
   * after whatever the server has named behind it since.
   */
  #throughNextPeriod(row: ChatRow): Partial<ChatRow> {
    const { chat, notJoined, unopened, passedInvitation } = row;
    const known = row.outside ?? unopened;
    const place = Math.max(known?.place ?? 0, this.#heads.get(chat) ?? 0);
    return {
      trouble: null,
      outside: known === null ? null : { ...known, place },
      notJoined: Math.max(notJoined ?? 0, unopened?.period ?? 0),
      passedInvitation: Math.max(passedInvitation ?? 0, unopened?.place ?? 0),
    };
  }
  #mustPause(chat: Uuid): void {
    const notBefore = this.#kept.chats.get(chat)?.refusals?.notBefore ?? 0;
    const pause = pauseUntil(notBefore, this.#host.now(), Math.max(...CLIENT_PACE.retrySeconds));
    if (pause > 0) throw new Waits('later', null, pause);
  }
  /**
   * One package of each device that has left some. Those that were asked for before and brought no device
   * in stand in the row `by`, and are taken first.
   */
  async #packages(
    by: Uuid,
    chat: Uuid | null,
    devices: readonly DeviceRef[],
    /** Before the next question when nobody had left keys. In a chat that stands the server says when. */
    emptyPauses: readonly number[] = [],
  ): Promise<readonly DevicePackage[]> {
    if (devices.length === 0) return [];
    const was = this.#kept.chats.get(by);
    const spare = was?.spare ?? null;
    const now = this.#host.now();
    const isFresh = Math.abs(now - (spare?.since ?? 0)) <= CLIENT_PACE.sparePackagesSeconds;
    const kept = (isFresh ? (spare?.packages ?? []) : []).filter((one) =>
      devices.some(({ account, device }) => account === one.account && device === one.device),
    );
    const others = devices.filter(({ device }) => !kept.some((one) => one.device === device));
    if (others.length === 0) return kept;
    const since = kept.length > 0 && spare !== null ? spare.since : now;
    const given = await this.#askForKeys(
      { by, chat, devices: others, emptyPauses },
      (move, fresh) => {
        const there = move.chat(by);
        if (was === undefined || there === null || !isStill(was, there)) return;
        move.changeChat(by, { spare: { packages: [...kept, ...fresh], since } });
      },
    );
    return [...kept, ...given];
  }
  /**
   * Each question takes a key of a device away, and the server gives only so many a day. This device keeps
   * count itself, also over a restart, and does not ask where nothing can come of it. One whose answer was
   * lost is asked again as the same request, which takes nothing more. With the answer its id is over: the
   * same keys would come again, and no key may go into two chats. `keep` runs in the step that ends it.
   */
  async #askForKeys(
    ask: {
      by: Uuid;
      chat: Uuid | null;
      devices: readonly DeviceRef[];
      emptyPauses: readonly number[];
    },
    keep: (move: Move, packages: readonly DevicePackage[]) => void,
  ): Promise<readonly DevicePackage[]> {
    const { by, chat, emptyPauses } = ask;
    const devices = [...ask.devices].sort((a, b) => (a.device < b.device ? -1 : 1));
    const { account } = this.#core.device;
    const { keyRequestsPerDay, emptyKeysPerDay } = CLIENT_PACE;
    const people = [...new Set(devices.map((one) => one.account))].filter((one) => one !== account);
    const now = this.#host.now();
    // Looked at and counted in one, before it is asked: the answer may be lost, and another chat with the
    // same person may ask at the same time.
    const request = await this.#kept.move(async (move) => {
      const before = (await move.get('notes', `${KEY_REQUEST}/${by}`)) as KeyRequest | null;
      const age = now - (before?.at ?? 0);
      const isSame =
        before?.chat === chat &&
        before.devices.join() === devices.map(({ device }) => device).join() &&
        age >= 0 &&
        age < CLIENT_PACE.sameRequestSeconds;
      if (isSame) return before.request;
      for (const person of people) {
        const key = `${KEY_REQUESTS}/${person}`;
        const known = this.#requestsOf(await move.get('notes', key));
        const { times, empty, pause } = known;
        for (const [some, most] of [
          [times, keyRequestsPerDay],
          [empty, emptyKeysPerDay],
        ] as const) {
          const [first = now] = some;
          if (some.length >= most) throw new Waits('keys_later', person, first + DAY - now);
        }
        const last = empty.at(-1);
        if (last !== undefined) {
          const { newKeysOnLookSeconds, newKeysOnLookPart, newKeysOnLookPerDay } = CLIENT_PACE;
          const soonest = Math.max(newKeysOnLookSeconds, pause * newKeysOnLookPart);
          const isLook = this.#lookedAt - last >= soonest && empty.length < newKeysOnLookPerDay;
          const wait = isLook ? 0 : last + pause - now;
          if (wait > 0) throw new Waits('keys_missing', person, wait);
        }
        // Until there is an answer it counts as one that brings keys.
        move.put('notes', key, KEY_REQUESTS, 0, { ...known, times: [...times, now] });
      }
      const fresh = this.#host.newId();
      const named = devices.map(({ device }) => device);
      const asked: KeyRequest = { request: fresh, chat, devices: named, at: now };
      move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, asked);
      return fresh;
    });
    try {
      const given = await this.#post.packages(chat, devices, request);
      // One for each device that was asked for. The core can use no device twice.
      const packages = devices.flatMap(
        (one) =>
          given.find(({ account: of, device }) => of === one.account && device === one.device) ??
          [],
      );
      const empty = people.filter((person) => !packages.some((one) => one.account === person));
      await this.#kept.move(async (move) => {
        move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, null);
        keep(move, packages);
        for (const person of empty) {
          const key = `${KEY_REQUESTS}/${person}`;
          const known = this.#requestsOf(await move.get('notes', key));
          const last = emptyPauses.at(-1);
          if (last === undefined) continue;
          const pause = emptyPauses[known.empty.length] ?? last;
          const times = known.times.slice(0, -1);
          const asked: KeyRequests = { times, empty: [...known.empty, now], pause };
          move.put('notes', key, KEY_REQUESTS, 0, asked);
        }
      });
      return packages;
    } catch (error) {
      if (error instanceof PostError && !['no_answer', 'later'].includes(error.code)) {
        await this.#kept.move((move) => {
          move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, null);
          return Promise.resolve();
        });
      }
      if (!(error instanceof PostError) || error.code !== 'later' || stopsAll(error)) throw error;
      // It took nothing: the server says when to come again, and may be right about it before the day is over.
      await this.#kept.move(async (move) => {
        for (const person of people) {
          const key = `${KEY_REQUESTS}/${person}`;
          const known = this.#requestsOf(await move.get('notes', key));
          const times = known.times.filter((at) => at !== now);
          move.put('notes', key, KEY_REQUESTS, 0, { ...known, times });
        }
      });
      if (PAUSES.includes(error.reason)) throw error;
      // Another device of this person may have asked as well.
      const [person = null] = people;
      throw new Waits('keys_later', person, error.afterSeconds ?? DAY / keyRequestsPerDay);
    }
  }
  /** Those of the last day. A time that is still to come was noted by a wrong clock. */
  #requestsOf(value: unknown): KeyRequests {
    const { times = [], empty = [], pause = 0 } = (value ?? {}) as Partial<KeyRequests>;
    const now = this.#host.now();
    const ofToday = (all: readonly UnixSeconds[]) =>
      all.filter((at) => at <= now && at > now - DAY);
    return { times: ofToday(times), empty: ofToday(empty), pause };
  }
  /** The person asks for it: the server decides then, and one press is one question. */
  async #mayAskOnceMore(move: Move, people: readonly Uuid[]): Promise<void> {
    for (const person of people) {
      const key = `${KEY_REQUESTS}/${person}`;
      const { times, empty } = this.#requestsOf(await move.get('notes', key));
      const { keyRequestsPerDay, emptyKeysPerDay } = CLIENT_PACE;
      const isUsedUp = times.length >= keyRequestsPerDay || empty.length >= emptyKeysPerDay;
      if (!isUsedUp && empty.length === 0) continue;
      const asked: KeyRequests = {
        times: times.slice(1 - keyRequestsPerDay),
        empty: empty.slice(1 - emptyKeysPerDay),
        pause: 0,
      };
      move.put('notes', key, KEY_REQUESTS, 0, asked);
    }
  }
  /** The core could not use what it was given. The next try asks for other packages. */
  async #unlessUnusable(chat: Uuid, error: unknown): Promise<void> {
    const hasBroken = error instanceof ProtectedError && error.code === 'internal';
    if (!(error instanceof Unusable) && !hasBroken) throw error;
    // Kept ones at which the core fails within would stop this chat for good.
    await this.#kept.move((move) => {
      if (move.chat(chat) !== null) move.changeChat(chat, { spare: null });
      return Promise.resolve();
    });
    if (!(error instanceof Unusable)) throw error;
    const { reason } = error;
    await this.#cameToNothing(chat, new PostError('refused', reason, null, 'POST /chat-packages'));
  }

  async #devicesOf(people: readonly Uuid[]): Promise<DeviceRef[]> {
    const { account, device: self } = this.#core.device;
    const now = this.#host.now();
    const devices: DeviceRef[] = [];
    for (const one of people) {
      const list =
        one === account
          ? await this.#core.lists.own(now)
          : (await this.#core.lists.contact(one, now)).list;
      devices.push(...(list?.devices ?? []).map(({ device }) => ({ account: one, device })));
    }
    return devices.filter(({ device }) => device !== self);
  }

  /**
   * Before a new period: has the server this person in the chat that is there? When it called the chat of a
   * stranger one with somebody else, nobody brings that one in. For these two there is no such chat then,
   * as the server says it itself when it is asked for their keys there.
   */
  async #mustBeNamedThere(chat: Uuid, person: Uuid): Promise<void> {
    const route = 'GET /chat-queues/{id}/people';
    const news = await this.#post.people(chat, 0);
    if (news === null) throw new ServerFault();
    if (news.people.some(({ account }) => account === person)) return;
    throw new PostError('refused', 'not_found', null, route);
  }

  /**
   * A new chat with its first text, or a new period of one that cannot be read any more. `row`: the chat as
   * it was read, or a new one that is to follow `previous`. False: nothing was begun, for the text goes no
   * more, or the chat is another one by the time its people's keys are here.
   */
  async #begin(
    was: ChatRow,
    first: OutgoingRow | null,
    previous: Uuid | null = null,
  ): Promise<boolean> {
    const row = previous === null ? was : this.#asFollowing(was, previous);
    const { chat, kind, status, room } = row;
    const { account } = this.#core.device;
    const people = kind === 'own' ? [account] : row.people;
    /** The period that is over; null for a chat nobody has begun. */
    const before = status ?? row.outside;
    const person = kind === 'dm' ? (people.find((one) => one !== account) ?? null) : null;
    if (person !== null) {
      const learned = await this.#lists.meet(person);
      if (learned === null) throw new Waits('no_protected_device', person);
      if (learned === 'stopped') throw new Waits('stopped', person);
      if (learned === 'held') throw this.#withoutList([person]);
    }
    if (person !== null && before !== null) await this.#mustBeNamedThere(chat, person);
    if (person !== null && first?.goesAgain !== undefined) {
      const { list } = await this.#core.lists.contact(person, this.#host.now());
      const reader = list?.identity ?? null;
      const isForOther = await this.#kept.move(async (move) => {
        const now = await move.stillWaits(first);
        return now === null || this.#isForOther(move, now, reader);
      });
      if (isForOther) return false;
    }
    const devices = await this.#devicesOf(people);
    // The server knows no chat yet that nobody has begun.
    const known = before === null ? null : chat;
    // Of a chat that is to follow another one nothing is kept before the server has it.
    const by = row.previous ?? chat;
    this.#mustPause(by);
    const emptyPauses = person === null ? [] : CLIENT_PACE.emptyKeysSeconds;
    const packages = await this.#packages(by, known, devices, emptyPauses);
    if (person !== null && !packages.some((one) => one.account === person)) {
      throw new Waits('keys_missing', person, emptyPauses[0]);
    }
    const previousPlace = before?.place ?? null;
    return this.#kept
      .move(async (move) => {
        const there = move.chat(chat);
        if (!this.#mayStillBegin(move, { was, there, previous })) return false;
        // The person may have discarded the text the chat was to begin with.
        const waits = first === null ? null : await move.stillWaits(first);
        if (first !== null && (waits === null || waits.isDropped)) return false;
        const next = waits === null ? null : { ...waits, chat };
        if (previous !== null) move.putChat(this.#asFollowing(there ?? was, previous));
        const records = status === null ? null : await this.#kept.recordsOf(chat);
        const now = this.#host.now();
        if (status !== null) await this.#kept.open(chat);
        // Whoever begins a period there waits for no yes. The core is told before, in whatever state it is.
        if (status !== null && kind === 'dm') {
          move.took(await this.#core.chats.acceptRequest(chat, now));
        }
        const roster = people.map((one) => ({
          account: one,
          role: kind === 'dm' ? ('member' as const) : ('owner' as const),
        }));
        const period = (before?.period ?? 0) + 1;
        const input = { chat, kind, period, roster, packages, previousPlace, now };
        const started = move.took(await this.#core.chats.start(input).catch(asUnusable));
        this.#kept.isOpen(chat, true);
        const [wait] = started.status.waitsFor;
        if (wait !== undefined) throw new Waits(wait.reason, wait.account);
        if (previous !== null && move.chat(previous)?.status != null) {
          // Before anything is encrypted: the first text says already what was read in the one before.
          await this.#kept.follows(move, chat, previous);
          await this.#kept.letGo(previous);
        }
        const named = next === null ? null : await this.#named(move, next);
        const text =
          named === null
            ? null
            : await this.#keepSealed(move, named, move.took(await this.#seal(named)), 0);
        move.changeChat(chat, {
          pending: {
            way: before === null ? 'start' : 'period',
            prepared: started.prepared,
            previousPlace,
            kind,
            person,
            room,
            text,
            isUnanswered: false,
            madeAt: now,
            before: records,
          },
        });
        return true;
      })
      .catch(async (error: unknown) => {
        if (error instanceof NotForThem && first !== null) {
          await this.#notStored(first, { state: 'refused', refusal: WRONG_PERSON });
        } else await this.#unlessUnusable(by, error);
        return false;
      });
  }
  /** The row of a chat that is to follow another one. What is known of it stays. */
  #asFollowing(row: ChatRow, previous: Uuid): ChatRow {
    return {
      ...row,
      ...(this.#isShutOut(row) ? this.#throughNextPeriod(row) : {}),
      // Whoever writes there without having been asked has said yes.
      isAccepted: row.isAccepted || !row.isNew,
      isRequest: false,
      isOver: false,
      previous,
      hasOutgoing: true,
    };
  }
  /** Whether what was decided before the server was asked for lists and keys still holds. */
  #mayStillBegin(
    move: Move,
    all: { was: ChatRow; there: ChatRow | null; previous: Uuid | null },
  ): boolean {
    const { was, there, previous } = all;
    if (previous !== null) {
      const old = move.chat(previous);
      const isWaiting = old?.isOver === true && !this.#isFollowed(previous);
      if (!isWaiting || !isPair(old.people, was.people)) return false;
      if (there === null) return was.isNew;
    }
    if (there === null || !isStill(was, there) || there.pending !== null) return false;
    const [one, two] = [was, there].map(({ status, outside }) => status ?? outside);
    if (one?.period !== two?.period || one?.place !== two?.place) return false;
    // The person has not said yes to whoever asks there.
    return previous !== null || there.kind !== 'dm' || !isAsked(there);
  }

  /** A chat of two is over: its next text begins another one, which follows it once the server has it. */
  async #beginAnew(previous: Uuid, next: OutgoingRow): Promise<Done> {
    // The server hears of a decline first. Else it would name the old chat, and is asked again.
    await this.#errands.run();
    const before = this.#kept.chats.get(previous);
    if (before?.isOver !== true || this.#isFollowed(previous)) return 'went';
    const { people } = before;
    // The one the server knows for these two and this device is not in, unless it is this very chat, or is
    // gone as well.
    const unopened = [...this.#kept.chats.values()].filter(
      (one) =>
        one.chat !== previous &&
        !one.isNew &&
        !one.isOver &&
        !this.#unnamed.has(one.chat) &&
        one.status === null &&
        isPair(one.people, people),
    );
    // One this device has stayed out of: it goes on there.
    const left = unopened.find((one) => one.notJoined !== null || this.#isShutOut(one));
    // One it is in for the server alone, as when a chat is there again that was given up here. Whatever
    // this device begins, the server names that one: it goes on there too, in a period of its own.
    const back = unopened.find((one) => one.unopened === null && one.outside !== null);
    if (left === undefined && back !== undefined && !(await this.#mayBeginAnew(back))) {
      throw new Waits('not_in');
    }
    const aside = left ?? back;
    // One whose invitation may still open, tried or not. Beside it the server takes no other, and a key of
    // theirs would be lost. Where nobody has invited this device nothing would come of the waiting.
    const mayOpen = unopened.some((one) => one.unopened !== null || one.outside === null);
    if (aside === undefined && mayOpen) throw new Waits('later');
    // Nothing begins there by itself: whoever writes has said yes, and what goes once more nobody writes.
    if (aside !== undefined && !aside.isAccepted && (left !== undefined || aside.isRequest)) {
      const waiting = (await this.#kept.outgoing(previous)).filter(({ state }) => !isStuck(state));
      if (waiting.every((one) => one.goesAgain !== undefined)) throw new Waits('later');
    }
    // What was begun in it has no answer yet, and nothing else begins before.
    if (aside?.pending != null) throw new Waits('later');
    const from = aside ?? { ...begunHere(this.#host.newId()), people };
    const { chat } = from;
    try {
      if (aside?.isRequest === true) {
        // The yes is for the one this text is written to, and for nobody the server calls by that name.
        const person = this.#otherOf(before);
        if (person !== null) await this.#mustBeNamedThere(chat, person);
        await this.#post.accept(chat, aside.conversation);
      }
      // The next step looks again at what there is.
      const isBegun = await this.#inTurn(chat, () => this.#begin(from, next, previous));
      if (!isBegun) return 'read_first';
    } catch (error) {
      const isNo = error instanceof PostError && error.reason === 'not_found';
      if (aside === undefined || !isNo) throw error;
      // The server does not have that one any more either. The next step begins one that nobody knows yet.
      await this.#isOver(aside);
      return 'went';
    }
    await this.#inTurn(chat, () => this.#work(chat, false));
    const isLeft = this.#kept.chats.get(previous)?.isOver === true && !this.#isFollowed(previous);
    const waits = (await this.#kept.outgoing(previous)).some(({ state }) => !isStuck(state));
    // The other one was faster: the next round finds that chat. Asked again at once, nothing would differ,
    // and each time a device of theirs would lose a package.
    if (!isLeft || !waits) return 'went';
    const old = this.#kept.chats.get(previous);
    if (old === undefined || !this.#isEnough(old)) throw new Waits('later');
    const { reason = null, route = null } = this.lastRefusal ?? {};
    throw new PostError('refused', reason, null, route);
  }
  /** The server knows no such chat of two any more: the next text begins another one. */
  #isGone(row: ChatRow | undefined): boolean {
    if (row?.kind !== 'dm' || row.isNew || row.isOver) return false;
    return !this.#stands.has(row.chat);
  }
  #isOver(was: ChatRow): Promise<boolean> {
    return this.#kept.still(was, (move) => {
      move.changeChat(was.chat, { isOver: true });
      return Promise.resolve();
    });
  }
  #isFollowed(chat: Uuid): boolean {
    return [...this.#kept.chats.values()].some(({ previous }) => previous === chat);
  }
  /**
   * What stood in a chat that is over stands above what is written in the one after it, each line at its
   * place. That goes for the lines that warn as well: the server can end a chat at any time, and must not
   * wipe out by it what tells of its doings.
   */
  async #takeOver(move: Move, from: Uuid, to: Uuid): Promise<void> {
    const old = move.chat(from);
    if (old === null) return;
    if (!hasSamePeople(move, from, to)) {
      if (move.chat(to)?.previous === from) move.changeChat(to, { previous: null });
      return;
    }
    await unsureAfterEnd(move, from);
    const goesAgain = await this.#goAgain(move, from);
    const before = move.chat(to);
    const hasKeys = before?.status != null;
    const lines = await move.lines(from);
    const notes = [...lines, ...(await move.lines(to))].flatMap(({ line }) =>
      line.type === 'text' ? [] : [line],
    );
    /** Between the last line of the one and the first of the other. */
    const add = (note: NoteRow): void => {
      move.put('texts', keyOfNote(note), to, note.place, note);
    };
    const at = this.#host.now();
    // A text that was withheld at the very end has no other trace. Whoever only asked hears nothing of an
    // end: it may have been a no.
    // Each time anew: a line from an earlier end says nothing of this one.
    const hasBegun = (await move.lines(to)).some(({ line }) => line.type === 'restarted');
    if (old.newestOther !== null && !hasBegun) {
      add({ type: 'restarted', chat: to, place: 0, at });
    }
    let hasSameKeys = old.status !== null;
    if (old.status !== null) {
      await this.#kept.open(from);
      const { binding } = await this.#core.chats.status(from, at);
      for (const { account, identity } of binding.roster) {
        if (account === this.#core.device.account || identity === null) continue;
        const { list, identityChangedAt } = await this.#core.lists.contact(account, at);
        if (list?.identity !== identity) hasSameKeys = false;
        if (identityChangedAt === null || list === null || list.identity === identity) continue;
        const isSaid = notes.some(
          (note) => note.type === 'new_keys' && note.by === account && note.at >= identityChangedAt,
        );
        if (!isSaid) {
          add({ type: 'new_keys', chat: to, place: 0.25, at: identityChangedAt, by: account });
        }
      }
      if (hasKeys) await this.#kept.follows(move, to, from);
      else if (before !== null) move.changeChat(to, { follows: from });
      // The records stay. A server that has lost the later chat may go on with this one.
      await this.#core.chats.unload(from);
      this.#kept.isOpen(from, false);
    }
    // Whom this person has written with does not ask again because the server has ended their chat. With
    // other keys they do.
    const now = move.chat(to);
    const isBlocked = old.people.some((one) => this.#kept.blocked.has(one));
    // Also when what they wrote was deleted here since.
    const hasWritten = old.isAccepted || old.newestOther !== null || old.answered !== undefined;
    const isKnown = !old.waitsForYes && hasWritten && hasSameKeys && !isBlocked;
    if (now !== null && isKnown && now.waitsForYes) {
      if (now.status !== null) {
        await this.#kept.open(to);
        const { status } = move.took(await this.#core.chats.acceptRequest(to, at));
        move.stands(to, status);
      }
      move.changeChat(to, { isAccepted: true, isRequest: false });
      putErrand(move, { do: 'accept', chat: to });
    }
    const outgoing = new Set((await move.waiting(from)).map(({ message }) => message));
    const above = Math.floor(Math.max(0, ...lines.map(({ line }) => line.place ?? 0))) + 1;
    const gone: TextRow[] = [];
    for (const { order, line: stood } of lines) {
      let line = stood;
      if (line.type === 'text') {
        // The other chat may have brought the word already that takes this text back.
        const isGone = await this.#reader.isTakenBack(move, line.from.account, line.message);
        if (isGone && !outgoing.has(line.message)) gone.push(line);
        // It may have come once more before the two were one. The first one counts, as within a chat.
        const twin = await move.textOf(to, line.from.account, line.message);
        if (
          twin.row !== null &&
          twin.key !== line.key &&
          twin.row.contentHash === line.contentHash
        ) {
          if (twin.row.state === 'removed') gone.push(line);
          for (const mark of twin.row.marks ?? []) line = { ...line, ...withMark(line, mark) };
          move.put('texts', twin.key, to, 0, null);
        }
      }
      if (line.type !== 'text') {
        const note = { ...line, chat: to, place: line.place - above };
        move.put('texts', keyOfNote(line), from, order, null);
        move.put('texts', keyOfNote(note), to, order - above, note);
      } else if (line.place !== null) {
        const place = line.place - above;
        move.putText({ ...line, chat: to, place }, place);
      } else if (!outgoing.has(line.message)) {
        // The server had it, and its place was never read: it stays among those it was written with.
        move.putText({ ...line, chat: to }, order - above);
      }
    }
    const { last } = old;
    if (last !== null && move.chat(to)?.last === null) {
      move.changeChat(to, { last: { ...last, place: last.place - above } });
    }
    for (const { message, from: by } of gone) {
      await this.#reader.remove(move, to, message, by.account, null);
    }
    const next = move.chat(to);
    // Of one that never opened here the server alone had said whose conversation it is.
    const conversation = next?.conversation ?? (neverOpened(old) ? null : old.conversation);
    const differs = old.orderDiffersAt === null ? null : old.orderDiffersAt - above;
    const orderDiffersAt = differs ?? next?.orderDiffersAt ?? null;
    // The count goes on in the chat that follows.
    const missed = { ...next?.missed };
    for (const [device, { count, place }] of Object.entries(old.missed ?? {})) {
      missed[device] ??= { count, place: place - above };
    }
    move.changeChat(to, { previous: null, conversation, orderDiffersAt, missed });
    // What was not read before is still not read, unless something below it was.
    const readPlace = next?.readPlace ?? 0;
    const isUnread = old.unread > 0 && readPlace <= 0;
    await this.#countUnread(move, to, isUnread ? old.readPlace - above : readPlace);
    await this.#moveTexts(move, from, to, above);
    // What was taken back is said in the one that goes on, if nobody was known well enough before: as when
    // nobody had answered in the one that is over, or in the later one.
    if (hasKeys && !goesAgain) await this.#sayAgain(move, to);
  }
  /** The server did not take the chat that was to follow: its text stands in the old one, as before. */
  #giveBack(chat: Uuid, previous: Uuid): Promise<void> {
    return this.#kept.move(async (move) => {
      if (move.chat(chat)?.previous !== previous) return;
      if (!hasSamePeople(move, chat, previous)) {
        // It stands by itself, with what was written for it.
        move.changeChat(chat, { previous: null });
        return;
      }
      let isNoEnd = false;
      for (const row of await this.#kept.outgoing(chat)) {
        if (row.isDropped) {
          move.dropOutgoing(row.message);
          this.#reader.forgetDropped(move, row.message);
          continue;
        }
        const text = await move.ownText(row.message);
        if (text !== null) move.putText({ ...text, chat: previous }, UNPLACED + row.number);
        move.putOutgoing({ ...row, chat: previous });
        isNoEnd ||= row.goesAgain !== undefined && row.state === 'refused';
      }
      move.dropChat(chat);
      if (isNoEnd) await this.#standStill(move, previous);
    });
  }

  async #postStart(
    row: ChatRow,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
  ): Promise<'went' | 'read_first'> {
    const { chat } = row;
    const { place, period } = pending.prepared;
    if (pending.isLeft === true) return this.#lostStart(row, pending);
    const isUnknown =
      pending.isUnanswered &&
      row.status === null &&
      (await this.#arrivedIn(chat, place - 1)) === undefined;
    if (isUnknown && (await this.#beginElsewhere(row, pending))) return 'went';
    let news: ChatNews;
    try {
      news = await this.#post.start(chat, pending);
    } catch (error) {
      if (!(error instanceof PostError)) throw error;
      if (error.code === 'no_answer' && !pending.isUnanswered) {
        await this.#kept.stillPending(chat, pending, (move) => {
          move.changeChat(chat, { pending: { ...pending, isUnanswered: true } });
          return Promise.resolve();
        });
      }
      if (error.code !== 'read_first' && error.code !== 'refused') throw error;
      if (row.status === null) {
        if (await this.#isOwnStart(chat, pending)) {
          // The no is about this try. An earlier one was taken.
          await this.#started(chat, pending, null);
          return 'went';
        }
        // It may have been taken all the same. Its keys are not given up for one no.
        const count = this.#refusalsOf(row)?.count ?? 0;
        if (pending.isUnanswered && count + 1 < CLIENT_PACE.refusalsInARow) {
          await this.#cameToNothing(chat, error);
        }
        // The other one asked first, or was faster: the next round finds the chat, and an invitation.
        if (error.code === 'read_first' || error.reason === NOT_ACCEPTED) {
          if (!(await this.#forget(chat, pending, null))) return 'went';
          if (row.previous !== null) await this.#giveBack(chat, row.previous);
          await this.#cameToNothing(row.previous ?? chat, error);
        }
        this.lastRefusal = { chat, route: error.route, reason: error.reason };
        if (!(await this.#forget(chat, pending, error.reason))) return 'went';
        if (row.previous !== null) await this.#giveBack(chat, row.previous);
        return 'went';
      }
      const done = await this.#lostStart(row, pending);
      const now = this.#kept.chats.get(chat);
      const isOvertaken =
        (now?.status?.place ?? 0) > (pending.previousPlace ?? 0) ||
        (now !== undefined && knownLists(now) > knownLists(row));
      if (done === 'read_first' && !isOvertaken) await this.#cameToNothing(chat, error);
      return done;
    }
    if (news.chat !== chat) {
      if (!(await this.#moveTo(row, pending, news))) {
        this.lastRefusal = { chat, route: 'POST /protected-chats', reason: WRONG_PERSON };
        if (!(await this.#forget(chat, pending, WRONG_PERSON))) return 'went';
        if (row.previous !== null) await this.#giveBack(chat, row.previous);
      }
      return 'went';
    }
    if (!(await this.#started(chat, pending, news.lists))) return 'went';
    if (pending.text !== null) {
      const text = pending.text;
      const outgoing = await this.#kept.get('outgoing', text.message);
      if (outgoing !== null) await this.#stored(chat, place + 1, outgoing as OutgoingRow, text);
    }
    if (period > 1) this.#wantRound();
    return 'went';
  }

  /**
   * What the core calls a beginning or a change it has made. One that was stored by a version before has no
   * name, and there the core takes any.
   */
  #attemptOf({ attempt }: { attempt?: Uuid }): Uuid {
    return attempt ?? this.#host.newId();
  }
  #started(
    chat: Uuid,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
    newestLists: number | null,
  ): Promise<boolean> {
    const { way, prepared } = pending;
    return this.#kept.stillPending(chat, pending, async (move, row) => {
      await this.#kept.open(chat);
      const now = this.#host.now();
      const { status } = move.took(
        await this.#core.chats.started(chat, this.#attemptOf(prepared), now),
      );
      await this.#reader.joined(move, row, { ...status, place: prepared.place }, row.people, now);
      if (row.previous !== null) await this.#takeOver(move, row.previous, chat);
      else if (way === 'period') await this.#sayAgain(move, chat);
      const { periodSeconds } = CLIENT_PACE;
      const count = (this.#periodsOf(row)?.count ?? 0) + 1;
      const wait = periodSeconds[Math.min(count, periodSeconds.length - 1)] ?? 0;
      move.changeChat(chat, {
        periods: way === 'start' ? null : { count, notBefore: this.#host.now() + wait },
        takenAt: null,
        begunAt: prepared.place,
        wantsRenewal: false,
        newestLists: Math.max(row.newestLists, newestLists ?? 0),
      });
    });
  }

  /**
   * A beginning had no answer, and the server knows no such chat: it never came there, or the server has
   * lost it since. The others may have read it by then, and what comes under the same id once more they
   * pass over: it would stand as sent and nobody would ever read it. So it begins under another id, with
   * keys that went into no chat. False, and the same beginning goes once more: it is new, there are no
   * keys, or the server goes on with another chat of the two and will name it.
   */
  async #beginElsewhere(
    row: ChatRow,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
  ): Promise<boolean> {
    const { chat, previous, kind } = row;
    const by = previous ?? chat;
    const { account } = this.#core.device;
    const people = kind === 'own' ? [account] : row.people;
    const hasOther = [...this.#kept.chats.values()].some(
      (one) =>
        one.chat !== chat &&
        one.chat !== previous &&
        !one.isNew &&
        !one.isOver &&
        !this.#unnamed.has(one.chat) &&
        kind === 'dm' &&
        isPair(one.people, row.people),
    );
    const { sameBeginningSeconds, emptyKeysSeconds } = CLIENT_PACE;
    const isNew = this.#host.now() - (pending.madeAt ?? 0) < sameBeginningSeconds;
    const isFirst = previous !== null && !this.#begunElsewhere.has(previous);
    if (hasOther || (isNew && !isFirst)) return false;
    const devices = await this.#devicesOf(people);
    const isFor = (packages: readonly DevicePackage[]): boolean =>
      people.every(
        (person) => person === account || packages.some((one) => one.account === person),
      );
    if (devices.length > 0) {
      const emptyPauses = kind === 'own' ? [] : emptyKeysSeconds;
      const ask = { by, chat: null, devices, emptyPauses };
      try {
        const given = await this.#askForKeys(ask, (move, packages) => {
          if (move.chat(by) === null || !isFor(packages)) return;
          move.changeChat(by, { spare: { packages, since: this.#host.now() } });
        });
        if (!isFor(given)) return false;
      } catch (error) {
        if (error instanceof Waits) return false;
        throw error;
      }
    }
    const isForgotten = await this.#forget(chat, pending, null, async (move) => {
      if (previous !== null) return;
      const now = move.chat(chat);
      if (now === null) return;
      const next = this.#host.newId();
      move.putChat({ ...now, chat: next });
      await this.#moveTexts(move, chat, next);
    });
    if (isForgotten && previous !== null) {
      this.#begunElsewhere.add(previous);
      await this.#giveBack(chat, previous);
    }
    this.#wantRound();
    return true;
  }
  /** The place this device wanted for its new period is taken, perhaps by itself. */
  async #lostStart(
    row: ChatRow,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
  ): Promise<'went' | 'read_first'> {
    const { chat } = row;
    const { place, period } = pending.prepared;
    const isBegun = await this.#isBegunAt(chat, place);
    if (isBegun && (await this.#isOwn(chat, place))) {
      await this.#started(chat, pending, null);
      return 'went';
    }
    await this.#goBack(chat, pending);
    if (isBegun) await this.#join(chat, place, period);
    // Else a text came to the old period first. It is passed, and the start goes behind it.
    await this.#readFirst(chat);
    return 'read_first';
  }
  /**
   * The core has given up the period before for this one. It goes back there: from a period that came to
   * nothing it could not join another one of the same number, nor begin it again.
   */
  #goBack(
    chat: Uuid,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
  ): Promise<boolean> {
    return this.#kept.stillPending(chat, pending, async (move) => {
      const { before } = pending;
      if (before != null) await this.#kept.putBack(move, chat, before);
      move.changeChat(chat, { pending: null });
    });
  }
  /** Somebody else has begun the period this device was about to begin, and brings it in. */
  async #giveWay(chat: Uuid, period: number): Promise<void> {
    const pending = this.#kept.chats.get(chat)?.pending ?? null;
    if (pending === null || pending.way === 'change' || pending.before == null) return;
    if (pending.prepared.period <= period) await this.#goBack(chat, pending);
  }
  async #isBegunAt(chat: Uuid, place: number): Promise<boolean> {
    const [first] = (await this.#arrivedIn(chat, place - 1))?.arrived ?? [];
    return first?.type === 'start' && first.place === place;
  }
  /** Whether the server has the beginning it was sent, whatever it answered. */
  async #isOwnStart(
    chat: Uuid,
    { prepared }: Extract<OutgoingChange, { way: 'start' | 'period' }>,
  ): Promise<boolean> {
    const { place } = prepared;
    return (await this.#isBegunAt(chat, place)) && (await this.#isOwn(chat, place));
  }
  /**
   * Whether the period that begins there is this device's own. The queue gives no bytes of a beginning, so
   * none can be compared: it is own when this device is in it and nobody has invited it.
   */
  async #isOwn(chat: Uuid, place: number): Promise<boolean> {
    return !(await this.#isInvited(chat, place)) && (await this.#isMember(chat));
  }
  async #isMember(chat: Uuid): Promise<boolean> {
    const { account, device } = this.#core.device;
    const news = await this.#post.people(chat, 0);
    const own = news?.people.find((one) => one.account === account);
    return own?.devices.includes(device) === true;
  }
  async #isInvited(chat: Uuid, place: number): Promise<boolean> {
    try {
      await this.#post.invitation(chat, place, this.#kept.chats.get(chat)?.kind ?? 'dm');
      return true;
    } catch (error) {
      if (error instanceof PostError && error.code === 'refused') return false;
      throw error;
    }
  }

  /**
   * These two people have a chat already: what was written goes there. The server only points to it. A
   * chat this device is in has to be with the same person; into another one it goes with the people of
   * the own row, and the core refuses a group of others. False: it is no chat of theirs.
   */
  async #moveTo(
    { chat, previous }: ChatRow,
    pending: OutgoingChange,
    news: ChatNews,
  ): Promise<boolean> {
    if (news.chat === previous) this.#stands.add(previous);
    const isTheirs = await this.#kept.move(async (move) => {
      const row = move.chat(chat);
      // It is on its way no more, and there is nothing to move.
      if (row === null || !isSamePending(row.pending, pending)) return true;
      const { kind, people } = row;
      const isSaid = news.person === null || people.includes(news.person);
      const isBack = !this.#kept.chats.has(news.chat) && this.#kept.moved.has(news.chat);
      const later = this.#kept.chatOf(news.chat);
      const isFree = !isBack || later === previous || later === chat;
      if (kind === 'group' || news.kind !== kind || !isSaid || !isFree) return false;
      const there = this.#kept.chats.get(news.chat);
      const isEmpty = there?.status == null && (there?.people.length ?? 0) === 0;
      const isOwn = kind === 'own' && there?.kind === 'own';
      const isOfTwo = there?.kind === 'dm' && isPair(there.people, people);
      if (!isEmpty && !isOwn && !isOfTwo) return false;
      await this.#kept.open(chat);
      move.took(await this.#core.chats.forget(chat));
      this.#kept.isOpen(chat, false);
      if (isBack) this.#cameBack(move, news.chat, people);
      else if (isEmpty) move.putChat({ ...(there ?? newChat(news.chat, kind)), people });
      await this.#hear(move, news);
      await this.#moveTexts(move, chat, news.chat);
      wroteFirst(move, news.chat);
      // The server goes on with a chat of before the one this was to follow. What stands in that one goes
      // along here and now: its lines are never out of sight.
      const isFollowing = previous !== null && previous !== news.chat && isBack;
      if (isFollowing && move.chat(news.chat)?.status != null) {
        await this.#takeOver(move, previous, news.chat);
      }
      move.changeChat(news.chat, { isOver: false });
      // The server has just named it.
      this.#unnamed = new Set([...this.#unnamed].filter((one) => one !== news.chat));
      this.#wantRound();
      return true;
    });
    if (!isTheirs) return false;
    // What waited there for the answer to this beginning waits no more.
    this.#waitsNoMore(news.chat);
    return true;
  }
  /** What waits in one chat waits in another, and nothing is left of the first. */
  async #moveTexts(move: Move, from: Uuid, to: Uuid, up = 0): Promise<void> {
    if (!hasSamePeople(move, from, to)) return;
    await this.#putTogether(move, from, to, null);
    move.leaveFor(from, to, up);
  }
  /**
   * The next text of a chat that is over begins another one. What the other one may not have had goes
   * before it, so that they read everything in the order it was written in. True when there was any.
   */
  #oldestFirst(chat: Uuid): Promise<boolean> {
    return this.#kept.move((move) => this.#goAgain(move, chat));
  }
  /** What was to go once more stays as it was: the server lets no other chat begin. */
  async #standStill(move: Move, chat: Uuid): Promise<void> {
    for (const row of await move.waiting(chat)) {
      if (row.goesAgain !== undefined && row.sealed === null)
        await this.#letStand(move, row, false);
    }
  }
  /**
   * Words that took texts back, of the last weeks: whoever had not fetched one still has the text, and
   * nobody may have written for days before the loss is noticed. Heard twice they say nothing new.
   */
  async #wordsAgain(move: Move, chat: Uuid): Promise<OutgoingRow[]> {
    const row = move.chat(chat);
    const other = row?.kind === 'dm' ? this.#otherOf(row) : null;
    if (row === null || other === null || row.waitsForYes) return [];
    if (this.#kept.blocked.has(other)) return [];
    const now = this.#host.now();
    const { list } = await this.#core.lists.contact(other, now);
    const waiting = await move.waiting(chat);
    // One that was refused goes no more by itself, and what it was refused for may be over with the chat.
    const onTheWay = takenBack(waiting.filter(({ state }) => state !== 'refused'));
    const words = (await this.#removed(move, row)).flatMap((one) => {
      const { message, removedAt, writtenFor, sealedFor, mark = null } = one;
      const isRecent = now - removedAt <= CLIENT_PACE.wordsAgainSeconds;
      if (!isRecent || onTheWay.has(message) || sealedFor !== (list?.identity ?? null)) return [];
      const word = { t: 'remove', message, mark } as const;
      return [{ ...waitsNew(chat, writtenFor, this.#host.newMessageId(), word), time: now }];
    });
    const again = words.slice(-CLIENT_PACE.wordsAgainAtOnce);
    const said = takenBack(again);
    for (const { message, content, state } of waiting) {
      const isSaid = content.t === 'remove' && said.has(content.message);
      if (isSaid && state === 'refused') move.dropOutgoing(message);
    }
    return again;
  }
  /** What this person took back in a chat of two, the oldest first, also what was deleted here since. */
  async #removed(move: Move, row: ChatRow): Promise<RemovedText[]> {
    const person = this.#otherOf(row);
    if (person === null) return [];
    const deleted = (await this.#kept.list('notes', REMOVED)).map(
      ({ value }) => value as RemovedText,
    );
    const there = (await move.lines(row.chat)).flatMap(({ line }): RemovedText[] => {
      if (line.type !== 'text' || line.removedAt === undefined || line.writtenFor === null)
        return [];
      const { message, removedAt, writtenFor, sealedFor = null } = line;
      return [{ message, person, removedAt, writtenFor, sealedFor, mark: markOf(line) }];
    });
    const all = [...deleted.filter((one) => one.person === person), ...there];
    return all.sort((one, two) => one.removedAt - two.removedAt);
  }
  /** After a new period: it begins behind whatever waits. */
  async #sayAgain(move: Move, chat: Uuid): Promise<void> {
    const words = await this.#wordsAgain(move, chat);
    if (words.length === 0) return;
    const last = (await move.waiting(chat)).at(-1)?.number ?? 0;
    for (const [at, word] of words.entries()) move.putOutgoing({ ...word, number: last + 1 + at });
    move.changeChat(chat, { hasOutgoing: true });
    this.#wantRound();
  }
  /**
   * The server has lost a chat, and with it texts the other one may never have had. Those of today go once
   * more by themselves, under the id they have: whoever had one drops the second. They go only to the
   * identity they were written for, and none with files, whose bytes may be gone as well. What its author
   * has taken back does not go, nor anything to somebody who is blocked. They stand before all that waits.
   */
  async #goAgain(move: Move, chat: Uuid): Promise<boolean> {
    const old = move.chat(chat);
    const now = this.#host.now();
    const { account } = this.#core.device;
    const other = old?.people.find((one) => one !== account);
    // The end of a request without an answer may have been a no. Nothing goes after it.
    const lines = await move.lines(chat);
    // Here or in a chat before this one.
    const isAnswered = lines.some(
      ({ line }) => line.type === 'text' && line.from.account === other,
    );
    const hasAnswered = isAnswered || old?.answered !== undefined;
    const isKnown = !old?.waitsForYes && (old?.isAccepted === true || hasAnswered);
    if (other === undefined || !isKnown || this.#kept.blocked.has(other)) return false;
    const { list } = await this.#core.lists.contact(other, now);
    const back = takenBack(await move.waiting(chat));
    let isAny = false;
    for (const row of await move.waiting(chat)) {
      if (row.goesAgain === undefined || row.sealed !== null || !back.has(row.message)) continue;
      await this.#letStand(move, row, false);
      isAny = true;
    }
    const answered = old?.answered ?? 0;
    const again: {
      order: number;
      line: TextRow;
      content: ProtectedContent;
      writtenFor: WrittenFor;
    }[] = [];
    for (const { order, line } of lines) {
      if (line.type !== 'text' || line.from.account !== account) continue;
      const { message, time, content, files, sealedFor = null, isUnsure = null } = line;
      if (line.removedAt !== undefined) continue;
      const isDoubtful =
        isUnsure === 'end' || isUnsure === 'place' || (line.state === 'sent' && order > answered);
      if (back.has(message) || line.letStandIn === chat) continue;
      const isOfToday = now - time <= CLIENT_PACE.newIdAfterSeconds;
      const isTheirs = sealedFor !== null && sealedFor === list?.identity;
      if (!isDoubtful || !isOfToday || !isTheirs || line.sentAgainAs !== undefined) continue;
      if (content === null || files.length > 0 || line.writtenFor === null) continue;
      if ((await move.outgoing(message)) === null) {
        again.push({ order, line, content, writtenFor: line.writtenFor });
      }
    }
    const words = await this.#wordsAgain(move, chat);
    if (again.length + words.length === 0) return isAny;
    // They were written before whatever waits.
    for (const row of await move.waiting(chat)) {
      const number = row.number + again.length + words.length;
      move.putOutgoing({ ...row, number });
      const text = await move.ownText(row.message);
      if (text !== null) move.putText(text, UNPLACED + number);
    }
    for (const [at, { order, line, content, writtenFor }] of again.entries()) {
      const { message, time, files, replyTo, place, contentHash, isUnsure } = line;
      const number = at + 1;
      const { replyMark = null } = line;
      const answers = { replyTo, replyMark, files };
      const row = { ...waitsNew(chat, writtenFor, message, content), number, time, ...answers };
      move.putOutgoing({ ...row, goesAgain: true });
      const stoodIn = [...(line.stoodIn ?? []), ...(place === null ? [] : [chat])];
      const stood = { chat, place, order, contentHash, isUnsure };
      const text = { ...line, place: null, contentHash: null, isUnsure: null, stoodIn, stood };
      move.putText({ ...text, state: 'sending' }, UNPLACED + number);
    }
    for (const [at, word] of words.entries()) {
      move.putOutgoing({ ...word, number: again.length + at + 1 });
    }
    move.changeChat(chat, { hasOutgoing: true });
    return true;
  }
  /**
   * What waits in two chats of the same people waits in one, in the order it was written in. What is
   * encrypted there already is on its way, and stays before the rest. `refusal`: why the ones that came
   * were not sent. The person may try again.
   */
  async #putTogether(move: Move, from: Uuid, to: Uuid, refusal: string | null): Promise<void> {
    const there = await move.waiting(to);
    const sealed = there.findLastIndex((row) => row.sealed !== null) + 1;
    const rest = there.slice(sealed);
    const all: OutgoingRow[] = there.slice(0, sealed);
    // One that was to follow the other has a text from there, with its number. Times say less: one that got
    // an id of another day has a new one.
    const isBack = move.chat(from)?.previous === to;
    const isBefore = (one: OutgoingRow, two: OutgoingRow): boolean =>
      isBack
        ? one.number < two.number
        : // Two of one second: their ids are in the order they were made in.
          one.time < two.time || (one.time === two.time && one.message < two.message);
    for (const row of await move.waiting(from)) {
      while (rest[0] !== undefined && isBefore(rest[0], row)) all.push(...rest.splice(0, 1));
      all.push(row);
    }
    all.push(...rest);
    let number = 0;
    for (const row of all) {
      if (row.chat === from && row.isDropped) {
        move.dropOutgoing(row.message);
        this.#reader.forgetDropped(move, row.message);
        continue;
      }
      number += 1;
      if (row.chat === to) {
        const text = await move.ownText(row.message);
        move.putOutgoing({ ...row, number });
        if (text?.state === 'sending') move.putText(text, UNPLACED + number);
        continue;
      }
      // Refused only because the other one had asked first: here is what they asked with.
      const isFree = row.state === 'refused' && row.refusal === NOT_ACCEPTED;
      const again = isFree ? { state: 'not_sent' as const, refusal: null } : {};
      const outcome = refusal === null ? again : { state: 'refused' as const, refusal };
      move.putOutgoing({ ...row, chat: to, number, sealed: null, waitsFor: null, ...outcome });
      move.changeChat(to, { hasOutgoing: true });
      const text = await move.ownText(row.message);
      if (text !== null) move.putText({ ...text, chat: to }, UNPLACED + number);
    }
  }

  /** A chat that was never taken: its keys go, its texts wait or are refused. */
  #forget(
    chat: Uuid,
    pending: Extract<OutgoingChange, { way: 'start' | 'period' }>,
    reason: string | null,
    also: (move: Move) => Promise<void> = () => Promise.resolve(),
  ): Promise<boolean> {
    const refused = reason === null ? null : (pending.text?.message ?? null);
    return this.#kept.stillPending(chat, pending, async (move) => {
      await this.#kept.open(chat);
      move.took(await this.#core.chats.forget(chat));
      this.#kept.isOpen(chat, false);
      move.changeChat(chat, { status: null, pending: null });
      for (const row of await this.#kept.outgoing(chat)) {
        if (row.isDropped) {
          move.dropOutgoing(row.message);
          this.#reader.forgetDropped(move, row.message);
          continue;
        }
        const isRefused = row.message === refused;
        if (isRefused && row.goesAgain !== undefined && move.chat(chat)?.previous == null) {
          // It was sent before: "not sent" is not true of it.
          await this.#letStand(move, row);
          continue;
        }
        move.putOutgoing({
          ...row,
          sealed: null,
          state: isRefused ? 'refused' : row.state,
          refusal: isRefused ? reason : row.refusal,
        });
      }
      await also(move);
    });
  }

  /** Of one chat. What makes no sense is not taken for nothing. */
  async #arrivedIn(chat: Uuid, after: number) {
    const { chats, broken } = await this.#post.arrived([{ chat, after }]);
    if (broken.length > 0) throw new ServerFault();
    return chats[0];
  }
  /** Reads a chat to its end, within its turn. */
  async #readFirst(chat: Uuid): Promise<void> {
    for (let answers = 0; answers < CLIENT_PACE.answersPerRound; answers += 1) {
      const after = this.#kept.chats.get(chat)?.status?.place;
      if (after === undefined) return;
      const given = await this.#arrivedIn(chat, after);
      if (given === undefined) return;
      this.#knowHead(chat, given.head);
      await this.#read(chat, given.arrived);
      const place = this.#kept.chats.get(chat)?.status?.place ?? 0;
      if (place >= given.head || place === after) break;
    }
    const was = this.#kept.chats.get(chat);
    const lists = await this.#lists.read(chat);
    if (lists === 'stopped' && was !== undefined) await this.#stopFor(was, 'stopped');
  }

  // What the server hears of it

  #reportLater(): void {
    if (this.#cancelReport !== null || this.#isClosed || this.#toReport().length === 0) return;
    this.#cancelReport = this.#host.later(CLIENT_PACE.reportAfterSeconds, () => {
      this.#cancelReport = null;
      void this.#guarded(() => this.tellFetched());
    });
  }
  #toReport() {
    return [...this.#kept.chats.values()].flatMap(({ chat, status, reported }) =>
      status !== null && status.place > reported && !this.rests.isResting('report', chat)
        ? [{ chat, place: status.place }]
        : [],
    );
  }
  /** Tells the server in one request what stands on this device. */
  async tellFetched(): Promise<void> {
    const places = this.rests.inOrder('report', this.#toReport());
    if (places.length === 0) return;
    const { queuesPerRequest } = PROTECTED_LIMITS;
    for (let at = 0; at < places.length; at += queuesPerRequest) {
      const tell = async (part: typeof places): Promise<void> => {
        await this.#post.fetched(part).catch((error: unknown) => {
          if (!(error instanceof PostError) || error.code !== 'refused') throw error;
          // One of them is no chat to the server any more. The others are told without it.
          if (part.length > 1) throw new ServerFault();
        });
        await this.#kept.move((move) => {
          for (const { chat, place } of part) {
            const { status = null, reported = 0 } = move.chat(chat) ?? {};
            if ((status?.place ?? 0) >= place && reported < place) {
              move.changeChat(chat, { reported: place });
            }
          }
          return Promise.resolve();
        });
      };
      const part = places.slice(at, at + queuesPerRequest);
      const came = await inParts(part, (some) => tell([...some]));
      if (this.#isOfAll('report', came)) throw new ServerFault();
      for (const { chat } of came.alone) this.#fails('report', chat);
    }
  }

  // The rest

  #inTurn<T>(chat: Uuid, work: () => Promise<T>): Promise<T> {
    const before = this.#turns.get(chat) ?? Promise.resolve();
    const answer = before.then(work);
    const ended = answer.catch(() => undefined);
    this.#turns.set(chat, ended);
    void ended.then(() => {
      if (this.#turns.get(chat) === ended) this.#turns.delete(chat);
    });
    return answer;
  }

  async #each<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
    const left = [...all];
    const failures: unknown[] = [];
    await Promise.all(
      Array.from({ length: CLIENT_PACE.chatsAtOnce }, async () => {
        for (
          let one = left.shift();
          one !== undefined && failures.length === 0;
          one = left.shift()
        ) {
          try {
            await work(one);
          } catch (error) {
            failures.push(error);
          }
        }
      }),
    );
    if (failures.length > 0) throw failures[0];
  }

  /** What fails here is said, and tried again by itself where that helps. */
  async #guarded(work: () => Promise<void>): Promise<void> {
    if (this.#isClosed) return;
    try {
      await work();
      this.#failures = 0;
      this.#setState(this.#devices.isOut ? 'device' : 'ready');
      // What failed for one chat or one person alone is come back to, also when no round is on.
      const pause = this.rests.nextAfter(this.#host.now());
      if (pause !== null) this.#roundIn(pause);
    } catch (error) {
      if (error instanceof PostError) {
        if (error.code === 'no_answer' || error.code === 'later') this.#wasAway = true;
        const isDevice = error.code === 'state_old' || error.code === 'device_gone';
        const isNo = error.code === 'refused';
        if (isNo) this.lastRefusal = { chat: null, route: error.route, reason: error.reason };
        this.#setState(isDevice ? 'device' : isNo ? 'failed' : 'offline');
        if (error.code === 'device_gone' && this.#failures === 0) {
          this.#devices.doubt();
          this.#retryLater(null);
        }
        if (!isDevice) this.#retryLater(error.afterSeconds);
        // Nor is that the last word of a server.
        else this.#roundIn(CLIENT_PACE.ownListAgainSeconds);
      } else if (error instanceof StoreError) {
        this.#setState('full');
        this.#retryLater(null);
      } else if (error instanceof ProtectedError) {
        if (error.code === 'internal') await this.#kept.mendIfBroken();
        const step = stepAfter(error.code);
        this.#setState(
          step === 'locked'
            ? 'locked'
            : step === 'renew_device'
              ? 'device'
              : error.code === 'internal'
                ? 'failed'
                : 'offline',
        );
        if (step !== 'renew_device') this.#retryLater(null);
      } else {
        this.#setState('failed');
        this.#retryLater(null);
        this.#host.onUnforeseen(error);
      }
    }
  }
  #setState(state: EngineState): void {
    // What this device is told of itself is news as well.
    const { isClockWrong, isListForged, listChangedAt } = this.#devices;
    const { freshFrom, wantsSignIn, changesFrom } = this.device;
    const told = [
      ...[isClockWrong, isListForged, listChangedAt],
      ...[freshFrom, wantsSignIn, changesFrom],
    ].join('/');
    if (state === this.#state && told === this.#told) return;
    this.#state = state;
    this.#told = told;
    this.#onNews({ type: 'state', state });
  }
  /** The first answer after the server or the network was away: whatever waits is tried now. */
  #isAnswered(): boolean {
    if (!this.#wasAway) return false;
    this.#wasAway = false;
    return this.rests.back();
  }
  #retryLater(afterSeconds: number | null): void {
    const { retrySeconds } = CLIENT_PACE;
    const pause = retrySeconds[Math.min(this.#failures, retrySeconds.length - 1)] ?? 0;
    this.#failures += 1;
    this.#roundIn(Math.max(pause, afterSeconds ?? 0));
  }
  /** The earliest one asked for counts: a long pause of before holds up nothing that can go now. */
  #roundIn(seconds: number): void {
    const at = this.#host.now() + seconds;
    if (this.#isClosed || (this.#cancelRetry !== null && this.#retryAt <= at)) return;
    this.#cancelRetry?.();
    this.#retryAt = at;
    this.#cancelRetry = this.#host.later(seconds, () => {
      this.#cancelRetry = null;
      void this.sync();
    });
  }
}

/** Names of the person's devices, as each told the others. */
const NAMES = 'device-names';
const OWN_STEP = 'own-step';
const REFUSED_STEP = 'refused-step';
/** Devices the person takes off, until it is done. */
const LEAVING = 'leaving';
type RefusedStep = { entry: Uint8Array; expected: number };
const isRefused = (error: unknown): boolean =>
  error instanceof PostError && error.code === 'refused';
/** An answer that asking again would not change. */
const isLasting = (error: unknown): boolean =>
  isRefused(error) ||
  (error instanceof ProtectedError &&
    error.code !== 'entry_pending' &&
    !['locked', 'reload'].includes(stepAfter(error.code)));
type SignedStep =
  | {
      do: 'let_in';
      request: Uuid;
      entry: Uint8Array;
      answer: Uint8Array;
      ownChange: PreparedChange;
      lists: number;
      /** Absent in one of a version before. */
      copy?: CopyKeys | null;
    }
  | { do: 'remove'; entry: Uint8Array; copy?: CopyKeys | null; off?: Uuid }
  | { do: 'passkey'; entry: Uint8Array; copy: CopyKeys | null; passkey: SealedPasskey };
/** `expected`: the number of the entry before it. */
type OwnStep = SignedStep & { expected: number };

const isSame = (one: Uint8Array, two: Uint8Array): boolean =>
  one.length === two.length && one.every((byte, at) => byte === two[at]);

/** The step that is under way is still this one. */
const isStep = async (move: Move, step: OwnStep): Promise<boolean> => {
  const now = (await move.get('notes', OWN_STEP)) as OwnStep | null;
  return now !== null && isSame(now.entry, step.entry);
};

/** A version 7 uuid, as the server reads it. */
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A text is for the person it was written to, and for nobody else the server may name. */
const WRONG_PERSON = 'wrong_person';
/** Of a change the server did not take without a word that says why, or took and gave to nobody. */
const CHANGE_LOST = 'change_lost';
/** What the server says when the other one of two people asks, and this one has not accepted. */
const NOT_ACCEPTED = 'request_not_accepted';
const DAY = 24 * 3_600;
const RESTS = 'rests';
const KEY_REQUESTS = 'key_requests';
type KeyRequests = {
  times: readonly UnixSeconds[];
  /** Those that brought no keys. */
  empty: readonly UnixSeconds[];
  /** Seconds after the last one of these. */
  pause: number;
};
/** The one of a chat that no answer has come to yet. */
const KEY_REQUEST = 'key_request';
type KeyRequest = {
  request: Uuid;
  chat: Uuid | null;
  devices: readonly Uuid[];
  at: UnixSeconds;
};
/** Whether a chat was begun by somebody this person has never accepted, as far as this device knows. */
const isStranger = (row: ChatRow | undefined): boolean => {
  if (row === undefined) return true;
  const { waitsForYes, hasOutgoing, previous } = row;
  return waitsForYes && !hasOutgoing && previous === null;
};
/** The texts whose author has taken them back, and the word of it still waits. */
const takenBack = (waiting: readonly OutgoingRow[]): ReadonlySet<Uuid> =>
  new Set(waiting.flatMap(({ content }) => (content.t === 'remove' ? [content.message] : [])));
/** Nothing has happened to it yet. */
const waitsNew = (
  chat: Uuid,
  writtenFor: WrittenFor,
  message: Uuid,
  content: ProtectedContent,
): OutgoingRow => ({
  chat,
  writtenFor,
  message,
  number: 0,
  time: 0,
  state: 'not_sent',
  waitsFor: null,
  refusal: null,
  isWanted: false,
  isDropped: false,
  replyTo: null,
  content,
  files: [],
  uploads: [],
  sealed: null,
});
/** A chat this device begins waits for nobody's yes here. */
const begunHere = (chat: Uuid): ChatRow => ({
  ...newChat(chat, 'dm'),
  isNew: true,
  waitsForYes: false,
});
/** Within a move. This person writes to somebody who has not asked on this screen: that is a yes. */
const wroteFirst = (move: Move, chat: Uuid): void => {
  const row = move.chat(chat);
  if (row?.waitsForYes === true && !isAsked(row)) move.changeChat(chat, { isAccepted: true });
};
/** Thrown within a move, so that nothing of the chat is taken over. */
class OlderLists extends Error {
  readonly people: readonly Uuid[];
  constructor(people: readonly Uuid[]) {
    super('older_lists');
    this.people = people;
  }
}
/** What the other devices of this person hear of a chat that is no request any more. */
const acceptedNote = ({ chat, status, outside, readPlace, people }: ChatRow, person: Uuid) =>
  ({
    t: 'own_chat',
    chat: {
      chat,
      kind: 'dm',
      person,
      period: status?.period ?? outside?.period ?? 0,
      isRequest: false,
      waitsForYes: false,
      people,
      readPlace: Math.max(readPlace, 0),
      clearedAt: null,
      mutedUntil: null,
      pinnedAt: null,
    },
  }) as const;
/** What was asked for a change cannot be used: a package that is over, or none at all. */
class Unusable extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}
/** What a row keeps of it. */
function briefOf(status: ChatStatus): ChatBrief {
  const { chat, state, period, epoch, place, waitsFor, isChangeNeeded, renewAt } = status;
  return { chat, state, period, epoch, place, waitsFor, isChangeNeeded, renewAt };
}
const asUnusable = (error: unknown): never => {
  if (!(error instanceof ProtectedError) || stepAfter(error.code) !== 'pass') throw error;
  throw new Unusable(error.code);
};
/** What only a chat that is there can bring. */
const IN_THE_CHAT: readonly WaitReason[] = ['not_in', 'no_protected_device', 'lists_missing'];
/** In its group. Whoever was taken out can be brought in again, also at a place that was passed since. */
const isInside = (row: ChatRow | undefined): boolean =>
  row?.status != null && row.trouble !== 'not_in';
/** The newest version of its people's lists this device has read or heard of. */
const knownLists = ({ lists, newestLists }: ChatRow): number => Math.max(lists, newestLists);
/** It was stopped for what a list says, and there is a newer one. */
const hasNewLists = ({ trouble, lists, newestLists }: ChatRow): boolean =>
  trouble === 'stopped' && newestLists > lists;
const placeOf = ({ status, outside }: ChatRow): number => status?.place ?? outside?.place ?? 0;

/** Needs no question, however old it is: the person has answered it, or it is no text. */
const mayGo = ({ isWanted, content }: OutgoingRow): boolean => isWanted || !isShown(content);

const isStuck = (state: OutgoingRow['state']): boolean =>
  state === 'ask_again' || state === 'refused';
/**
 * Whether what stands in one chat may go into another. Asked wherever anything does, within the move that
 * does it: whose a chat was may have changed since it was chosen.
 */
function hasSamePeople(move: Move, from: Uuid, to: Uuid): boolean {
  const one = move.chat(from);
  const two = move.chat(to);
  if (one === null || two === null || one.kind !== two.kind) return false;
  return one.kind === 'dm' ? isPair(one.people, two.people) : one.kind === 'own';
}
/** Somebody is in the group a text was not written for. */
class NotForThem extends Error {}
/** By the group of the core alone, whatever a row or the server says. */
const isGroupFor = (binding: ChatBinding, writtenFor: WrittenFor, self: Uuid): boolean => {
  if (binding.kind !== writtenFor.kind) return false;
  const others = binding.roster.map(({ account }) => account).filter((one) => one !== self);
  if (writtenFor.kind === 'group') return binding.chat === writtenFor.chat;
  if (writtenFor.kind === 'own') return others.length === 0;
  return others.length === 1 && others[0] === writtenFor.person;
};
/** From a screen always as it was shown. By its id alone only within, and in tests. */
export type Named = Uuid | ChatOnScreen;
const idOf = (named: Named): Uuid => (typeof named === 'string' ? named : named.chat);
