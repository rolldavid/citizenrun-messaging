import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  CopyKeys,
  DeviceState,
  HeldPasskey,
  LogProof,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { AskedError } from './one-of-many.ts';
import { isSame } from './bytes.ts';
import { everythingFor } from './archive.ts';
import { BEGUN } from './asked.ts';
import type { Kept, Move } from './kept.ts';
import { ownProofOf } from './lists.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, isWaitAfterReturn } from './post.ts';
import type { Post, StoredCopy } from './post.ts';
import { newChat } from './rows.ts';
import type { ChatRow } from './rows.ts';
import type { DeviceStore } from './store.ts';

/** So long after a return the server lets nobody else change the list. */
const PROTECTED_AFTER_RETURN = 3_600;
/** By the days the server names. One that was never seen comes first. */
const longestAway = (seen: readonly { device: Uuid; on: string | null }[]): Uuid | null =>
  seen.toSorted((one, two) => (one.on ?? '').localeCompare(two.on ?? ''))[0]?.device ?? null;
const isFromAhead = (error: unknown): boolean =>
  (error instanceof ProtectedError && error.code === 'list_ahead') ||
  (error instanceof PostError && error.reason === 'list_ahead');

/** What this person has read and written stays. The next text of either side brings new keys. */
async function outOf(kept: Kept, move: Move, row: ChatRow): Promise<void> {
  const { chat, kind, status, outside } = row;
  kept.isOpen(chat, false);
  const waiting = await kept.outgoing(chat);
  if (kind === 'own') {
    for (const { message } of waiting) move.dropOutgoing(message);
    move.dropChat(chat);
    return;
  }
  const before = status === null ? outside : { period: status.period, place: status.place };
  move.putChat({
    ...row,
    status: null,
    outside: before,
    lists: 0,
    takenAt: null,
    pending: null,
    refusals: null,
    spare: null,
    trouble: null,
    wantsRenewal: false,
    wantsChange: false,
  });
  for (const text of waiting) {
    // One nobody knows of may have arrived.
    const isOpen = text.sealed !== null && text.sealed.isBack !== true;
    move.putOutgoing({ ...text, sealed: null, state: isOpen ? 'ask_again' : text.state });
  }
}

/** `from`: when it is asked for again by itself. Null: the person signs in once more first. */
type FreshWait = { from: UnixSeconds | null };
/** The entry with which a passkey brings this device back, until the server has answered. */
type ComingBack = {
  entry: Uint8Array;
  copy: CopyKeys | null;
  /** The number of the entry before it. */
  expected: number;
  gone: Uuid | null;
  /** Absent in a note of an older version. */
  lacks?: Lacks;
};
/** What the core says of the copy at the return. It says so once: the next look goes by what was taken then. */
export type Lacks = {
  /** The newest texts may be missing, or there was nothing at all. */
  isBehind: boolean;
  isDamaged: boolean;
};
const COMING_BACK = 'coming-back';
/** This device came back with a passkey, and the person has not said "Done" since. */
export type Returned = {
  at: UnixSeconds;
  /** Until then only this device changes the list. */
  until: UnixSeconds;
  /** Whose place it took. */
  gone: Uuid | null;
};
const RETURNED = 'returned';
/** Packages that were made, and that the server has not said yes to. */
const GIVEN = 'packages';
type Given = {
  device: Uuid;
  madeAt: UnixSeconds;
  packages: readonly { package: Uint8Array; lastResort: boolean; expiresAt: UnixSeconds }[];
};
const FRESH_WAIT = 'fresh-wait';

const LISTED: readonly DeviceState[] = ['active', 'waiting'];
const OUT: readonly DeviceState[] = ['removed', 'replaced', 'state_old'];

/** Makes this device one of its account's, and keeps it able to be written to. */
/** What the screens are told of this device. */
export type SeenDevice = Pick<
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
>;
export class DeviceSetup {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #store: Pick<DeviceStore, 'forPasskeys'>;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  readonly #newId: () => Uuid;
  readonly #hasLog: boolean;
  #isReady = false;
  #doubts = 0;
  #looking: Promise<boolean> | null = null;
  /** What the screens are told while the server is asked once more: the last answer, until the new one is there. */
  #before: SeenDevice | null = null;
  #hasLooked = false;
  /** What this device is, as far as it knows. */
  state: DeviceState = 'new';
  /** The account has devices, and this one is none of them. */
  hasOthers = false;
  /** By the server's word there is no list, and nobody has said here that one may be begun. */
  hasNoList = false;
  #mayBegin: boolean;
  /** The person has said that a list is to begin here. */
  #isWanted = false;
  /** By the server's word alone, and for the choice of a page alone. */
  hasReader = false;
  hasPasskey: boolean | null = null;
  /** Another device of this account let this one in: what was written before is there. */
  isLinked = false;
  /** Until when a code of this device can be answered; null when it shows none. */
  codeUntil: UnixSeconds | null = null;
  /** The answer to the last code did not fit it: nothing was connected. */
  hasCodeFailed = false;
  /** The core has seen two versions of the own list, both signed. It keeps that until a fresh start. */
  isListForged = false;
  /** When the server put another list in the place of the own one, or that one back. */
  listChangedAt: UnixSeconds | null = null;
  #freshWait: FreshWait | null = null;
  /** A fresh start waits until then, for somebody has just come back with a passkey. */
  get freshFrom(): UnixSeconds | null {
    return this.#freshWait?.from ?? null;
  }
  /** That time is over, and the server wants a new sign-in before the fresh start. */
  get wantsSignIn(): boolean {
    return this.#freshWait?.from === null;
  }
  returned: Returned | null = null;
  /** The passkey has to be touched once more: another device changed the list before the answer came. */
  wantsTouch = false;
  /** In the transaction with which this device is on the list again. */
  readonly #cameBack: (move: Move, lacks: Lacks) => void;
  get isClockWrong(): boolean {
    return this.#kept.isClockWrong;
  }
  get listEntries(): number {
    return this.entries.length;
  }
  /** Of the last look at the server: entries of the own list, and when each device was there. */
  entries: readonly Uint8Array[] = [];
  lastSeen: readonly { device: Uuid; on: string | null }[] = [];
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    /** The one that was opened, whatever lies around it. */
    store: Pick<DeviceStore, 'forPasskeys'>;
    post: Post;
    now: () => UnixSeconds;
    newId: () => Uuid;
    /** Whether this application has the keys of the log. */
    hasLog: boolean;
    cameBack: (move: Move, lacks: Lacks) => void;
    /** Whether this device begins a list by itself where the server says that there is none. */
    mayBegin: boolean;
  }) {
    this.#mayBegin = input.mayBegin;
    this.#cameBack = input.cameBack;
    this.#core = input.core;
    this.#kept = input.kept;
    this.#store = input.store;
    this.#post = input.post;
    this.#now = input.now;
    this.#newId = input.newId;
    this.#hasLog = input.hasLog;
  }

  /**
   * True when this device may take part. Every step is stored before the next one, and each looks first
   * at what the server has: whatever was begun before the application was closed is gone on with.
   */
  ready(): Promise<boolean> {
    if (this.#isReady) return Promise.resolve(true);
    if (this.#looking === null) {
      this.#before = this.#hasLooked ? this.#asItIs() : null;
      this.#looking = this.#look()
        .then((isReady) => {
          this.#hasLooked = true;
          return isReady;
        })
        .finally(() => {
          this.#before = null;
          this.#looking = null;
        });
    }
    return this.#looking;
  }
  /** As the last whole answer of the server left it. Nobody is shown what is known halfway through a look. */
  get seen(): SeenDevice {
    return this.#before ?? this.#asItIs();
  }
  #asItIs(): SeenDevice {
    const { state, hasOthers, hasNoList, hasReader, hasPasskey, hasCodeFailed } = this;
    const { listEntries, isClockWrong, isListForged, listChangedAt, freshFrom, wantsSignIn } = this;
    return {
      ...{ state, hasOthers, hasNoList, hasReader, hasPasskey, hasCodeFailed },
      ...{ listEntries, isClockWrong, isListForged, listChangedAt, freshFrom, wantsSignIn },
    };
  }
  async #look(): Promise<boolean> {
    const doubts = this.#doubts;
    const begun = await this.#kept.move(async (move) =>
      move.took(await this.#core.begin(this.#now())),
    );
    this.state = begun.state;
    await this.#lookForForgery();
    const said = await this.#post.ownDevices();
    const { entries, proof, packagesLeft, isTied, lastSeen } = said;
    this.hasReader = said.hasReader;
    this.hasPasskey = said.hasPasskey;
    this.entries = entries;
    this.lastSeen = lastSeen;
    const fresh = (await this.#kept.get('notes', 'fresh')) as Uint8Array | null;
    this.#freshWait = (await this.#kept.get('notes', FRESH_WAIT)) as FreshWait | null;
    const isFresh = fresh !== null;
    this.hasNoList = false;
    this.returned = (await this.#kept.get('notes', RETURNED)) as Returned | null;
    const coming = (await this.#kept.get('notes', COMING_BACK)) as ComingBack | null;
    if (coming !== null) {
      this.hasOthers = true;
      if (!(await this.#isBack(coming, entries))) return false;
      begun.state = 'active';
    }
    // It was in use when it began anew, and the answer was lost.
    const hasBegunAnew = isFresh && entries[0] !== undefined && isSame(entries[0], fresh);
    if (begun.state === 'linking' && !isFresh) {
      this.hasOthers = entries.length > 0;
      const isLate = (await this.#kept.get('notes', 'late')) !== null;
      if (isLate || !(await this.#finishLink(isTied))) {
        if ((await this.#kept.get('notes', 'late')) !== null) this.state = 'removed';
        return false;
      }
      this.state = 'waiting';
    } else if (begun.state === 'new' || begun.state === 'linking' || hasBegunAnew) {
      const isFirst = await this.#first(entries);
      this.hasOthers = entries.length > 0 && !isFirst;
      if (!isFirst) return false;
      this.state = 'active';
    } else if (!LISTED.includes(begun.state) && begun.state !== 'replaced') {
      return false;
    } else if (!(await this.#learnOwn(entries, proof))) {
      return false;
    } else if (!isTied) {
      // Signed in again, with the keys still here.
      try {
        await this.#post.tie((given) => this.#core.proveDevice(given));
      } catch (error) {
        if (error instanceof PostError && error.code === 'device_gone') this.state = 'removed';
        throw error;
      }
    }
    const { device: self } = this.#core.device;
    const own = await this.#core.lists.own(this.#now());
    const listed = own?.devices.find(({ device }) => device === self);
    this.isLinked = listed !== undefined && listed.addedBy !== self;
    await this.#sealForPasskeys();
    if (packagesLeft < PROTECTED_LIMITS.packagesPerDevice / 2) await this.#givePackages();
    // The answer was lost, and they are there.
    else if ((await this.#kept.get('notes', GIVEN)) !== null) await this.#areGiven();
    // Somebody may have doubted it while the server was asked.
    this.#isReady = doubts === this.#doubts;
    return true;
  }

  /**
   * The key of a browser's store, for every passkey of the list as it is now: one of them opens the store where
   * the server does not give its part. The chats go on without it, and the next look tries again. Of two lists
   * one is somebody else's, and nothing is sealed for a passkey of either.
   */
  async #sealForPasskeys(): Promise<void> {
    if (this.#store.forPasskeys === undefined || this.isListForged) return;
    try {
      const { passkeys } = await this.#core.recovery.state(this.#now());
      const ids = passkeys.map(({ device }) => device);
      await this.#store.forPasskeys(ids, (name, key) => this.#core.recovery.sealHere(name, key));
    } catch {
      // It is stored whole or not at all.
    }
  }

  async #lookForForgery(): Promise<void> {
    const { account } = this.#core.device;
    const own = await this.#core.lists.contact(account, this.#now());
    this.isListForged = own.state === 'fraud';
    this.listChangedAt = own.identityChangedAt;
  }

  /** Notes whether an entry counts as one from days ahead. */
  async #ofNow(account: Uuid, work: () => Promise<void>): Promise<void> {
    try {
      await work();
      this.#kept.fromAhead.delete(account);
    } catch (error) {
      if (isFromAhead(error)) this.#kept.fromAhead.add(account);
      throw error;
    }
  }
  /**
   * Sends the entry this device begins a list with. One that was signed while the clock stood days ahead
   * would be refused until those days have come: another one is signed the next time.
   */
  async #sendFirst(name: 'entry' | 'fresh', send: () => Promise<void>): Promise<void> {
    try {
      await this.#ofNow(this.#core.device.account, send);
    } catch (error) {
      if (isFromAhead(error)) {
        await this.#kept.move((move) => {
          move.put('notes', name, '', 0, null);
          return Promise.resolve();
        });
      }
      throw error;
    }
  }

  /** What the other devices of this person did to the list. False: this one is on it no more. */
  async #learnOwn(entries: readonly Uint8Array[], proof: LogProof | null): Promise<boolean> {
    const { account, device: self } = this.#core.device;
    await this.#ofNow(account, () =>
      this.#kept.move(async (move) => {
        const now = this.#now();
        const input = { account, entries, proof: this.#hasLog ? proof : null, handle: null, now };
        move.took(await this.#core.lists.learn(input));
      }),
    );
    await this.#lookForForgery();
    // Only the core knows whether another list stands in the place of the one this device is on. It says
    // `active` again when the server names that one again.
    const { state } = await this.#kept.move(async (move) =>
      move.took(await this.#core.begin(this.#now())),
    );
    const own = await this.#core.lists.own(this.#now());
    const isListed = own?.devices.some(({ device }) => device === self) === true;
    this.state = LISTED.includes(state) && !isListed ? 'removed' : state;
    return LISTED.includes(this.state);
  }

  /**
   * The code this new device shows to one the person uses already. A second one ends the first. What it
   * holds goes from screen to camera, and into no request.
   */
  async showCode(): Promise<{ text: string; expiresAt: UnixSeconds }> {
    if (await this.ready()) throw new ProtectedError('device_not_active');
    if (this.state !== 'new' && this.state !== 'linking') {
      throw new ProtectedError('device_not_active');
    }
    await this.#noFresh();
    const code = await this.#kept
      .move(async (move) => {
        const made = move.took(await this.#core.link.show(this.#now(), this.entries));
        move.put('notes', 'code', '', 0, made.request);
        return made;
      })
      .catch((error: unknown) => {
        if (error instanceof ProtectedError && error.code === 'link_mismatch') return null;
        throw error;
      });
    if (code === null) {
      // It has shown one for another list of this account, and its keys are bound to that: it needs new ones.
      await this.#kept.move((move) => {
        move.put('notes', 'late', '', 0, true);
        return Promise.resolve();
      });
      this.state = 'removed';
      throw new ProtectedError('device_not_active');
    }
    const { request, text, offer, expiresAt } = code;
    this.state = 'linking';
    this.hasCodeFailed = false;
    await this.#post.offer(request, offer);
    this.codeUntil = expiresAt;
    return { text, expiresAt };
  }

  /** Whether the code of this device was answered, and the answer is one to it. */
  async #finishLink(isListed: boolean): Promise<boolean> {
    const request = (await this.#kept.get('notes', 'code')) as Uuid | null;
    if (request === null) return false;
    const found = await this.#post.pairing(request);
    if (found === null) {
      await this.#endCode(request, isListed);
      return false;
    }
    const { entries, answer, place } = found;
    if (answer === null || place === null) return false;
    const own = (await this.#post.chats()).chats.find(({ kind }) => kind === 'own');
    if (own === undefined) return false;
    const invitation = await this.#post.invitation(own.chat, place, 'own');
    const { account } = this.#core.device;
    const { chat, period, conversation, room, lists } = own;
    try {
      const isIt = await this.#kept.move(async (move) => {
        // Another code is shown since then: this answer is none to that one.
        if ((await move.get('notes', 'code')) !== request) return false;
        const expected = { chat, kind: 'own' as const, period, people: [account] };
        const join = { ...invitation, place, expected };
        const { own: status } = move.took(
          await this.#core.link.finish({ entries, answer, join }, this.#now()),
        );
        move.putChat({
          ...newChat(chat, 'own'),
          conversation,
          room,
          status,
          people: [account],
          takenAt: place,
          lists,
          newestLists: lists,
        });
        move.put('notes', 'code', '', 0, null);
        this.#kept.isOpen(chat, true);
        return true;
      });
      if (!isIt) return false;
    } catch (error) {
      if (!(error instanceof ProtectedError)) throw error;
      // Whoever answered did not see this code, or the server changed something. Another code is needed.
      const isEnded = await this.#endCode(request, isListed);
      if (isEnded) this.hasCodeFailed = error.code !== 'link_expired';
      return false;
    }
    this.codeUntil = null;
    return true;
  }
  /**
   * `isListed`: somebody let this device in, and the answer was not taken in time. No list takes a device
   * twice, so it needs new keys: from here on it counts as removed.
   */
  async #endCode(request: Uuid, isListed: boolean): Promise<boolean> {
    const isEnded = await this.#kept.move(async (move) => {
      if (isListed) move.put('notes', 'late', '', 0, true);
      // Another one is shown since then, and goes on.
      if ((await move.get('notes', 'code')) !== request) return false;
      move.put('notes', 'code', '', 0, null);
      return true;
    });
    if (isEnded || isListed) this.codeUntil = null;
    return isEnded;
  }

  /**
   * Comes back with a passkey that was touched just now. `gone`: whose place this device takes; without it, and
   * with a full list, the one that was away the longest by what the server says. Everything the passkey opens
   * is asked for first: a key or a front that somebody made for nobody must hide nothing.
   */
  async comeBack(held: HeldPasskey, gone: Uuid | null): Promise<void> {
    if (OUT.includes(this.state)) throw new ProtectedError('device_not_active');
    if (await this.ready()) return;
    await this.#noFresh();
    const { signingKeys, copies } = await everythingFor(this.#post);
    const now = copies.find(({ isAside }) => !isAside) ?? null;
    let takes = gone;
    for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
      // Asked before the list: one that changes in between is then only ahead of the log.
      const { account } = this.#core.device;
      const proof = this.#hasLog
        ? await ownProofOf(this.#post, { account, identity: null, number: 0 })
        : null;
      const { entries, lastSeen } = await this.#post.ownDevices();
      let coming: ComingBack;
      try {
        coming = await this.#signBack(held, {
          ...{ signingKeys, now, entries, proof },
          gone: takes,
        });
      } catch (error) {
        const isFull = error instanceof ProtectedError && error.code === 'too_many_devices';
        const away = takes === null && isFull ? longestAway(lastSeen) : null;
        if (away === null) throw error;
        takes = away;
        continue;
      }
      try {
        await this.#post.entry(coming.entry, coming.expected, { copy: coming.copy });
      } catch (error) {
        // Another device was faster, or the answer was lost: what the list says now decides.
        const isOpen =
          error instanceof PostError && ['read_first', 'no_answer'].includes(error.code);
        if (!isOpen) throw error;
        const { entries: there } = await this.#post.ownDevices();
        if (!there.some((one) => isSame(one, coming.entry))) continue;
      }
      await this.#isIn(coming);
      return;
    }
    throw new PostError('later');
  }
  /** Signed with the one of the passkey's keys that is on the list, and stored before it leaves. */
  async #signBack(
    held: HeldPasskey,
    given: {
      signingKeys: readonly { sealed: Uint8Array }[];
      now: StoredCopy | null;
      entries: readonly Uint8Array[];
      proof: LogProof | null;
      gone: Uuid | null;
    },
  ): Promise<ComingBack> {
    const { signingKeys, now, entries, proof, gone } = given;
    let first: unknown = new ProtectedError('passkey_needed');
    for (const [at, { sealed: passkey }] of signingKeys.entries()) {
      try {
        return await this.#kept.move(async (move) => {
          const before = (await move.get('notes', COMING_BACK)) as ComingBack | null;
          // The person chose another device to go: the server has not taken the first entry.
          if (before !== null && before.gone !== gone) await this.#giveUp(move, before.entry);
          const { entry, copy, front } = move.took(
            await this.#core.recovery.restore(
              held,
              {
                ...{ entries, passkey, proof, gone },
                copies: now?.keys.map(({ version, sealed }) => ({ version, sealed })) ?? [],
                fronts: now?.fronts.map(({ bytes }) => bytes) ?? [],
              },
              this.#now(),
            ),
          );
          // A copy is never without a front for long, also where there is no chat: then something is missing.
          const lacks = {
            isBehind: front === null || front.isBehind,
            isDamaged: front?.isDamaged === true,
          };
          const coming = { entry, copy, expected: entries.length, gone, lacks };
          move.put('notes', COMING_BACK, '', 0, coming);
          return coming;
        });
      } catch (error) {
        // One that was made for another list of this account opens nothing here.
        const isOther = error instanceof ProtectedError && error.code === 'archive_damaged';
        if (!isOther) throw error;
        if (at === 0) first = error;
      }
    }
    throw first;
  }
  /** The application was closed before the answer came. The touch is over: the same entry goes, or none. */
  async #isBack(coming: ComingBack, entries: readonly Uint8Array[]): Promise<boolean> {
    if (!entries.some((one) => isSame(one, coming.entry))) {
      if (entries.length !== coming.expected) {
        this.state = 'new';
        this.wantsTouch = true;
        return false;
      }
      await this.#post.entry(coming.entry, coming.expected, { copy: coming.copy });
    }
    await this.#isIn(coming);
    return true;
  }
  async #isIn({ entry, gone, lacks }: ComingBack): Promise<void> {
    const at = this.#now();
    const returned = { at, until: at + PROTECTED_AFTER_RETURN, gone };
    await this.#kept.move(async (move) => {
      move.took(await this.#core.lists.accepted(entry));
      await this.#beginsAnew(move);
      this.#cameBack(move, lacks ?? { isBehind: false, isDamaged: false });
      move.put('notes', RETURNED, '', 0, returned);
      move.put('notes', COMING_BACK, '', 0, null);
    });
    this.returned = returned;
    this.wantsTouch = false;
    this.codeUntil = null;
    this.state = 'active';
    this.#isReady = false;
  }
  /** "Done", after the person has looked at the devices and the passkeys on the list. */
  async settleReturn(): Promise<void> {
    await this.#kept.move((move) => {
      move.put('notes', RETURNED, '', 0, null);
      return Promise.resolve();
    });
    this.returned = null;
  }
  /** Under new keys a device is in none of its chats any more, and begins the group of the own devices anew. */
  async #beginsAnew(move: Move): Promise<void> {
    for (const row of this.#kept.chats.values()) await outOf(this.#kept, move, row);
    const { account } = this.#core.device;
    move.putChat({ ...newChat(this.#newId(), 'own'), isNew: true, people: [account] });
    for (const name of ['entry', 'fresh', FRESH_WAIT, 'code']) move.put('notes', name, '', 0, null);
    this.#freshWait = null;
  }

  /**
   * "Start fresh": a new identity for an account whose devices are all lost, with this one as its first.
   * One that is in use begins anew when its list exists in two versions, and keeps what it has read.
   * The entry is stored before it leaves, so that one whose answer was lost is known again. `isFirst`: the person
   * begins where there is no list. Nothing is given up by that, whatever another device has done meanwhile.
   */
  async startFresh(isFirst = false): Promise<void> {
    // The keys of a device that was taken off cannot come back: they are erased first.
    if (OUT.includes(this.state)) throw new ProtectedError('device_not_active');
    // What the person was shown when they pressed: that there is no list, or that there is one they give up.
    let isOfNone = isFirst || this.seen.hasNoList;
    if ((await this.ready()) && !this.isListForged) return;
    if (this.hasNoList) {
      isOfNone = true;
      this.#mayBegin = true;
      this.#isWanted = true;
      if (await this.ready()) return;
    }
    // Another device has begun the list since. Nobody has said that it is to be given up.
    if (isOfNone && (isFirst || !this.isListForged)) throw new AskedError('begun_elsewhere');
    if (!this.isListForged && this.state !== 'new' && this.state !== 'linking') {
      throw new ProtectedError('device_not_active');
    }
    for (const isLast of [false, true]) {
      let entry = (await this.#kept.get('notes', 'fresh')) as Uint8Array | null;
      entry ??= await this.#kept.move(async (move) => {
        const signed = move.took(await this.#core.lists.reset(this.#now()));
        move.put('notes', 'fresh', '', 0, signed.entry);
        return signed.entry;
      });
      try {
        const signed = entry;
        await this.#sendFirst('fresh', () => this.#post.reset(signed));
        break;
      } catch (error) {
        await this.#noteFreshWait(error);
        if (!(error instanceof PostError) || error.code !== 'read_first' || isLast) throw error;
        // The server had this one, and another device has started fresh since.
        await this.#kept.move((move) => {
          move.put('notes', 'fresh', '', 0, null);
          return Promise.resolve();
        });
      }
    }
    this.#isReady = false;
    await this.ready();
  }

  /**
   * Nothing was stored, and the same entry goes again when the hour is over. The server wants a sign-in of the
   * last minutes by then: without it the person is asked, and nothing is asked of the server before that.
   */
  async #noteFreshWait(error: unknown): Promise<void> {
    const isSignIn =
      error instanceof PostError &&
      error.reason === 'recent_sign_in_required' &&
      this.#freshWait !== null;
    if (!isSignIn && !isWaitAfterReturn(error)) return;
    const wait: FreshWait = {
      from: isSignIn ? null : this.#now() + (error.afterSeconds ?? CLIENT_PACE.namedPauseSeconds),
    };
    await this.#kept.move((move) => {
      move.put('notes', FRESH_WAIT, '', 0, wait);
      return Promise.resolve();
    });
    this.#freshWait = wait;
  }
  async #giveUp(move: Move, entry: Uint8Array): Promise<void> {
    try {
      move.took(await this.#core.lists.release(entry));
    } catch (error) {
      // The first entry of a list stands in nobody's way, and the core may not have kept it.
      if (!(error instanceof ProtectedError) || error.code !== 'list_invalid') throw error;
    }
  }
  /** Whether a fresh start that had to wait can go now. */
  get isFreshDue(): boolean {
    return this.freshFrom !== null && this.freshFrom <= this.#now();
  }
  /**
   * The person chose another way than the fresh start that waits. The server has said that it stored nothing of
   * its entry, so the core may give that up.
   */
  async #noFresh(): Promise<void> {
    if (this.#freshWait === null) return;
    await this.#kept.move(async (move) => {
      const fresh = (await move.get('notes', 'fresh')) as Uint8Array | null;
      if (fresh !== null) await this.#giveUp(move, fresh);
      move.put('notes', 'fresh', '', 0, null);
      move.put('notes', FRESH_WAIT, '', 0, null);
    });
    this.#freshWait = null;
  }

  /** Whether this device was taken off the list, or its keys are too old to go on with. */
  get isOut(): boolean {
    return OUT.includes(this.state);
  }

  /** The server does not take this session for the device any more: the next round looks again. */
  doubt(): void {
    this.#doubts += 1;
    this.#isReady = false;
  }

  /** The first device of an account. False when the account has devices, and this is none of them. */
  async #first(entries: readonly Uint8Array[]): Promise<boolean> {
    let entry = (await this.#kept.get('notes', 'entry')) as Uint8Array | null;
    if (entry === null && entries.length > 0) {
      // Whether this device started fresh, and the answer was lost.
      entry = (await this.#kept.get('notes', 'fresh')) as Uint8Array | null;
      if (entry === null) return false;
    }
    if (entry === null) {
      // A passkey for the chats of an account without a list: somebody had chats there, and a list that begins by
      // itself would hide it. What the server does not say is no "there is none".
      if (!this.#mayBegin || (this.hasPasskey !== false && !this.#isWanted)) {
        this.hasNoList = true;
        return false;
      }
      entry = await this.#kept.move(async (move) => {
        const signed = move.took(await this.#core.lists.first(this.#now()));
        move.put('notes', 'entry', '', 0, signed.entry);
        return signed.entry;
      });
    }
    const [first] = entries;
    const accepted = entry;
    const isBegun = (await this.#kept.get('notes', 'entry')) !== null;
    if (first === undefined) await this.#sendFirst('entry', () => this.#post.entry(accepted, 0));
    else if (!isSame(first, entry)) return false;
    await this.#kept.move(async (move) => {
      move.took(await this.#core.lists.accepted(accepted));
      await this.#beginsAnew(move);
      if (isBegun) move.put('notes', BEGUN, '', 0, true);
    });
    this.codeUntil = null;
    this.isListForged = false;
    return true;
  }

  /**
   * Those that were made go until the server has answered, and no others beside them: the core keeps the keys of
   * each. Asked only when the server has few, so it has not taken them yet.
   */
  async #givePackages(): Promise<void> {
    const { device } = this.#core.device;
    const given = await this.#kept.move(async (move): Promise<Given> => {
      const before = (await move.get('notes', GIVEN)) as Given | null;
      const age = this.#now() - (before?.madeAt ?? 0);
      const isGood =
        before?.device === device && age >= 0 && age < CLIENT_PACE.packagesAgainSeconds;
      if (isGood) return before;
      const { packagesPerDevice } = PROTECTED_LIMITS;
      const { packages } = move.took(
        await this.#core.packages.make(packagesPerDevice, true, this.#now()),
      );
      const made = { device, madeAt: this.#now(), packages };
      move.put('notes', GIVEN, '', 0, made);
      return made;
    });
    try {
      await this.#post.givePackages(given.packages);
    } catch (error) {
      // A no is about these very ones, as with a clock that was wrong. The next ones are made anew.
      if (error instanceof PostError && error.code === 'refused') await this.#areGiven();
      throw error;
    }
    await this.#areGiven();
  }
  #areGiven(): Promise<void> {
    return this.#kept.move((move) => {
      move.put('notes', GIVEN, '', 0, null);
      return Promise.resolve();
    });
  }
}
