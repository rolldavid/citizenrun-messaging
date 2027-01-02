import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ArchiveFront,
  ArchiveLine,
  ArchivePiece,
  HeldPasskey,
  OwnContactNote,
  ProtectedContent,
  ProtectedCore,
  RecoveryView,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import {
  chatNoteOf,
  contactNoteOf,
  idOf,
  isInCopy,
  joined,
  isThere,
  lineOf,
  renewed,
  sumOf,
  inPiece,
  isKnown,
} from './archive-lines.ts';
import type { Lacks } from './devices.ts';
import type { Kept, Move } from './kept.ts';
import { noteNames } from './names.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, ServerFault } from './post.ts';
import type { Post, StoredCopy, StoredPiece } from './post.ts';
import { isFromBefore, recallChats, recallText } from './recall.ts';
import { TAKEN_BACK, textOfDeleted } from './rows.ts';
import type { Line, TextRow } from './rows.ts';
import type { Checked } from './touch.ts';

// The sealed copy of this person's chats, with which a device comes back. It is made of numbered pieces: some
// hold the people and the chats, the others the texts in the order they came. The front names them all.
//
// What changes here is noted in the very transaction that changes it, and goes into the copy a little later.
// A piece is always written whole, from the lines it has with the server: nothing is written over with less.
// Several devices of a person write to one copy. Whoever was slower reads what the other one wrote, finds its
// own texts in it, and has nothing left to do.

const COPY = 'copy';
const PIECES = 'copy/piece';
const DUE = 'copy/due';
/** Since when there was no moment at which everything that is here was in the copy. */
const WAITS = 'copy/waits';
/** Texts that are gone from here, while a piece that may hold them does not open. */
const HELD = 'copy/held';
/** What this device itself last thought of a person or a chat, as a sum. */
const SAID = 'copy/said';
/** This device is on the list again, and has not read yet whom it wrote with. */
const RECALL = 'copy/recall';
/** How the client's part of the front is laid out. */
const LAYOUT = 1;

/** What this device knows of the copy. */
type CopyNote = {
  copy: Uuid;
  version: number;
  /** The newest piece there ever was. */
  highest: number;
  /** The pieces with the people and the chats. */
  base: readonly number[];
  /** Chats of which not every text was looked at yet, and how far the first of them was. */
  fill: { chats: readonly Uuid[]; after: number | null } | null;
  /** When this device came onto the list with the copy already there. Null: it has made the copy itself. */
  cameAt: UnixSeconds | null;
  isBehind: boolean;
  isDamaged: boolean;
  /**
   * Of a device that came back with a passkey: what was missing in the copy then. Nothing that comes later says
   * whether those texts were ever there, so it stays.
   */
  lacks?: Lacks;
};
/** `ids`: the lines in it, each with a sum of what may change in it. */
type PieceNote = {
  number: number;
  revision: number;
  ids: readonly (readonly [string, string])[];
  /** It did not open with the key of this version. */
  closed: number | null;
  /** The front names it, and the server does not have it. */
  isGone?: boolean;
  /** The key was turned since it was read: whoever went may have written over it, unseen by this device. */
  isToCheck?: boolean;
};
type DueNote = { id: string; key: string; mark: Uuid };
type Said = { id: string; sum: string };
/** What is done once a request was taken. */
type Settled = {
  done: readonly DueNote[];
  held: readonly DueNote[];
  said: readonly Said[];
};
type FrontData = { v: number; base: number[]; names: Record<Uuid, string> };

export type ArchiveView = {
  recovery: RecoveryView;
  /** Texts of here that are not in the copy yet. */
  isFilling: boolean;
  /** Texts of before are still on their way from the copy to this device. */
  isComing: boolean;
  isBehind: boolean;
  isDamaged: boolean;
  /** This device came back with a passkey to less than there was, and no text is in the copy yet. */
  isEmpty: boolean;
  /** Pieces that do not open. They are tried again with every new key. */
  closed: number;
  /** The front takes no more pieces: what is written now is not in the copy. */
  isFull: boolean;
  /** Since when something of here waits to go into it. Null when everything is in it. */
  waitsSince: UnixSeconds | null;
};
export type ArchiveInput = {
  core: ProtectedCore;
  kept: Kept;
  post: Post;
  now: () => UnixSeconds;
  newId: () => Uuid;
  /** What this person's devices are called, this one included. */
  names: () => Promise<ReadonlyMap<Uuid, string>>;
  /** Something has changed that the copy lacks. */
  onDue: () => void;
  /** Asks the server for the list of this person's own devices. */
  readOwnList: () => Promise<void>;
};

const sizeOf = (lines: readonly ArchiveLine[]): number =>
  new TextEncoder().encode(JSON.stringify(lines)).length;
const idOfText = ({ from, message }: TextRow): string =>
  idOf({ a: 'text', line: { from: from.account, message } });
const isClosedBy = (error: unknown): boolean =>
  error instanceof ProtectedError &&
  ['copy_key_unavailable', 'archive_damaged', 'archive_older', 'malformed'].includes(error.code);
const hasCode = (error: unknown, ...codes: readonly ProtectedError['code'][]): boolean =>
  error instanceof ProtectedError && codes.includes(error.code);
/** What another device did first, or what has to be done before. */
const isMoved = (error: unknown): boolean =>
  error instanceof PostError && error.code === 'read_first';

/**
 * Everything the passkey that was proved just now opens: all the keys and fronts, those of before as well. The
 * first request uses up the touch.
 */
export async function everythingFor(post: Post): Promise<{
  signingKeys: readonly { id: Uuid; sealed: Uint8Array }[];
  copies: readonly StoredCopy[];
}> {
  const { signingKeys, copies } = await post.copies();
  const whole: StoredCopy[] = [];
  for (const one of copies) {
    const [keys, fronts] = [[...one.keys], [...one.fronts]];
    for (let more = one.moreKeys; more;) {
      const before = Math.min(...keys.map(({ version }) => version));
      const next = await post.copyKeys(one.copy, before);
      if (next.keys.length === 0) break;
      keys.push(...next.keys);
      more = next.more;
    }
    for (let more = one.moreFronts; more;) {
      const before = Math.min(...fronts.map(({ key }) => key));
      const next = await post.copyFronts(one.copy, before);
      if (next.fronts.length === 0) break;
      fronts.push(...next.fronts);
      more = next.more;
    }
    whole.push({ ...one, keys, fronts, moreKeys: false, moreFronts: false });
  }
  return { signingKeys, copies: whole };
}

export class Archive {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  readonly #newId: () => Uuid;
  readonly #names: () => Promise<ReadonlyMap<Uuid, string>>;
  readonly #onDue: () => void;
  readonly #readOwnList: () => Promise<void>;
  /** The own list was asked for since the last look. */
  #hasNewList = false;
  #isFull = false;
  #note: CopyNote | null = null;
  readonly #pieces = new Map<number, PieceNote>();
  /** In which pieces a line is. */
  readonly #at = new Map<string, Set<number>>();
  /** Lines of pieces as they were read or written last. */
  readonly #lines = new Map<number, { revision: number; lines: readonly ArchiveLine[] }>();
  /** The server was asked since something was in doubt. */
  #isLooked = false;
  get isLooked(): boolean {
    return this.#isLooked;
  }
  #lookedAt: UnixSeconds | null = null;
  /**
   * When to look once more although nothing has changed here. After a return another device may still have had
   * something that was in no piece yet, and nobody says so. Null: no more.
   */
  get looksAgainAt(): UnixSeconds | null {
    const cameAt = this.#note?.cameAt ?? null;
    if (cameAt === null) return null;
    const times = CLIENT_PACE.copyLooksAfterReturn.map((after) => cameAt + after);
    return times.find((one) => one > (this.#lookedAt ?? 0)) ?? null;
  }
  /** Right after a return another device may be writing what this one has just read: "ready" is said after that. */
  #isFirstLookDue(): boolean {
    const cameAt = this.#note?.cameAt ?? null;
    const [first, , last] = CLIENT_PACE.copyLooksAfterReturn;
    if (cameAt === null || this.#now() - cameAt > last) return false;
    return this.looksAgainAt === cameAt + first;
  }
  /** Pieces to read once more, whatever is known of them: a write to them had no good answer. */
  readonly #doubtful = new Set<number>();
  /** A front is to be written although no piece has changed. */
  #wantsFront = false;
  /** How large the newest front is. */
  #frontBytes = 0;
  /** Something of the people or the chats may be another thing than in the copy. */
  #hasNotes = true;
  /** Since when something waits to go into the copy. */
  dueSince: UnixSeconds | null = null;
  /** The same over every start of the application and every try that failed. */
  #waitsSince: UnixSeconds | null = null;

  constructor(input: ArchiveInput) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#newId = input.newId;
    this.#names = input.names;
    this.#onDue = input.onDue;
    this.#readOwnList = input.readOwnList;
  }

  async begin(): Promise<void> {
    this.#kept.onChange = (move) => this.#noteChanges(move);
    await this.#load();
    const [due] = await this.#kept.list('notes', DUE, { limit: 1 });
    if (due !== undefined || this.#note?.fill != null || this.#toCheck().length > 0) {
      this.dueSince = this.#now();
      await this.#kept.move((move) => {
        this.#waits(move);
        return Promise.resolve();
      });
    }
  }
  async #load(): Promise<void> {
    this.#waitsSince = (await this.#kept.get('notes', WAITS)) as UnixSeconds | null;
    this.#note = (await this.#kept.get('notes', COPY)) as CopyNote | null;
    for (const all of [this.#pieces, this.#at]) all.clear();
    for (const { value } of await this.#kept.list('notes', PIECES)) this.#knows(value as PieceNote);
  }
  /** The server may have another copy than the one that was seen last. */
  doubt(): void {
    this.#isLooked = false;
  }

  async view(): Promise<ArchiveView> {
    const recovery = await this.#kept.look(() => this.#core.recovery.state(this.#now()));
    // With a new key the pieces are looked at again, and that has not begun.
    const isNewKey = this.#note !== null && recovery.copy?.version !== this.#note.version;
    return {
      recovery,
      isFilling: this.#note?.fill != null || isNewKey || this.#toCheck().length > 0,
      isComing: this.#note?.cameAt != null && (this.#doubtful.size > 0 || this.#isFirstLookDue()),
      isBehind: this.#note?.isBehind === true || this.#note?.lacks?.isBehind === true,
      isDamaged: this.#note?.isDamaged === true || this.#note?.lacks?.isDamaged === true,
      isEmpty: this.#note?.lacks?.isBehind === true && !this.#hasTexts(),
      closed: [...this.#pieces.values()].filter(({ closed }) => closed !== null).length,
      isFull: this.#isFull,
      waitsSince: this.#waitsSince,
    };
  }

  /** In the transaction with which this device is on the list again. */
  cameBack(move: Move, lacks: Lacks): void {
    move.put('notes', RECALL, '', 0, lacks);
  }
  /**
   * Whom this person wrote with, before the server is asked who that is: else everybody would be met for the
   * first time, and it could show somebody else unnoticed. The texts come after that, by themselves.
   */
  async recall(): Promise<void> {
    if ((await this.#kept.get('notes', RECALL)) === null) return;
    await this.see();
    await this.#readPieces(true);
    await this.#kept.move((move) => {
      move.put('notes', RECALL, '', 0, null);
      return Promise.resolve();
    });
    this.#isDue(false);
  }

  /** Learns the key and the front that the server has now, and writes nothing but a key that is due. */
  async see(): Promise<void> {
    const { passkeys, state } = await this.#state();
    if (passkeys.length === 0 || state === 'unfinished') return;
    this.#isLooked = false;
    await this.#look();
  }

  /** Brings the copy to what is here. There is one only while a passkey is on the list. */
  async bringUpToDate(): Promise<void> {
    const { passkeys, state } = await this.#state();
    if (passkeys.length === 0) {
      if (this.#note !== null || this.#waitsSince !== null) await this.#forget();
      return;
    }
    // Nobody has seen the passkey open anything: the person touches it once more first, and `check` asks for all
    // of it again. Until then there is nothing to do, and no time at which to try.
    if (state === 'unfinished') {
      this.dueSince = null;
      this.#isLooked = true;
      this.#lookedAt = this.#now();
      return;
    }
    const since = this.dueSince;
    this.dueSince = null;
    try {
      // There is none yet, and everything waits for it.
      if (this.#note === null && this.#waitsSince === null) {
        await this.#kept.move((move) => {
          this.#waits(move);
          return Promise.resolve();
        });
      }
      await this.#tryToBring();
      await this.#restsNow();
    } catch (error) {
      // What was written in the memory may not be on the disk.
      this.dueSince = since ?? this.#now();
      this.#hasNotes = true;
      this.#isLooked = false;
      await this.#load().catch(() => undefined);
      const isPaused = error instanceof PostError && error.reason === 'protected_paused';
      // The copy alone is closed for now: the chats go on.
      if (!isPaused) throw error;
      const pause = Math.max(error.afterSeconds ?? 0, CLIENT_PACE.namedPauseSeconds);
      throw new PostError('later', 'copy_paused', pause, error.route);
    }
  }
  async #tryToBring(): Promise<void> {
    for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
      try {
        const { state: now, copy } = await this.#state();
        const isSame = copy?.version === this.#note?.version;
        const isWell = ['ready', 'stale'].includes(now) && copy?.isKeyOld === false && isSame;
        if (!this.#isLooked || !isWell || this.#note === null) await this.#look();
        await this.#readPieces();
        while (await this.#write()) if (!this.#isLooked) break;
        if (!this.#isLooked) continue;
        await this.#check();
        return;
      } catch (error) {
        this.#isLooked = false;
        // Each of them ends with another look at what the server has.
        const toLook = ['copy_key_unavailable', 'archive_older', 'piece_in_doubt'] as const;
        if (!isMoved(error) && !hasCode(error, ...toLook)) throw error;
      }
    }
    throw new ServerFault(null, 'POST /chat-copy/pieces');
  }
  /** In the transaction that leaves something for later. */
  #waits(move: Move): void {
    if (this.#waitsSince !== null) return;
    this.#waitsSince = this.#now();
    move.put('notes', WAITS, '', 0, this.#waitsSince);
  }
  /** Something may have come in the meantime. Then it waits no longer than the one before it. */
  async #restsNow(): Promise<void> {
    if (this.#waitsSince === null) return;
    await this.#kept.move(async (move) => {
      const [due] = await this.#kept.list('notes', DUE, { limit: 1 });
      if (due !== undefined || this.#note?.fill != null || this.#toCheck().length > 0) {
        this.#isDue(false);
        return;
      }
      this.#waitsSince = null;
      move.put('notes', WAITS, '', 0, null);
    });
  }
  #state(): Promise<RecoveryView> {
    return this.#kept.look(() => this.#core.recovery.state(this.#now()));
  }

  /**
   * With the touch of a passkey: which one of the list it is, and whether it opens what the server has for it.
   * Only after that the copy counts.
   */
  async check(held: HeldPasskey): Promise<Checked> {
    const { signingKeys, copies } = await this.#post.copies();
    const { passkeys } = await this.#state();
    const now = copies.find(({ isAside }) => !isAside);
    const theirs = signingKeys.filter(({ id }) => passkeys.some(({ device }) => device === id));
    for (const { id, sealed } of theirs) {
      const key = now?.keys.find(({ to }) => to === id);
      if (key === undefined) continue;
      const opens = await this.#kept.move(async (move) => {
        const given = { passkey: sealed, copy: key.sealed };
        return move.took(await this.#core.recovery.check(held, given, this.#now())).opens;
      });
      this.#isLooked = false;
      if (opens) return { passkey: id, opens, sealed };
    }
    const [first] = theirs;
    return { passkey: first?.id ?? null, opens: false, sealed: first?.sealed ?? null };
  }

  // The key and the front

  /** What the server has: the key is opened or turned, and the front is read. */
  async #look(): Promise<void> {
    this.#hasNewList = false;
    for (let tries = 0; tries < CLIENT_PACE.copyTurnsInARow; tries += 1) {
      const { copies } = await this.#post.copies();
      const there = copies.find(({ isAside }) => !isAside) ?? null;
      if (there === null) {
        await this.#beginCopy();
        continue;
      }
      if (await this.#opens(there)) {
        await this.#settleDoubts(there.copy);
        this.#isLooked = true;
        this.#lookedAt = this.#now();
        return;
      }
      const front = there.fronts[0]?.bytes ?? null;
      const { copy } = await this.#kept.move(async (move) =>
        move.took(await this.#core.recovery.turn({ from: there.version, front })),
      );
      await this.#post.turnCopy(copy).catch((error: unknown) => {
        // Another device was faster, and its key counts as well.
        if (!isMoved(error)) throw error;
      });
    }
    // It takes the keys and gives others: asked again later and later.
    throw new ServerFault(null, 'POST /chat-copy');
  }
  /**
   * Pieces this device has sent and has no yes for: the core hears of each what the server has, before it makes
   * another one or a front. That is so after every new start, and nothing is wrong with the copy.
   */
  async #settleDoubts(copy: Uuid): Promise<void> {
    const state = await this.#state();
    for (const number of state.copy?.inDoubt ?? []) {
      const { pieces } = await this.#post.copyPieces(copy, number + 1, 1);
      const there = pieces.find((one) => one.number === number)?.bytes ?? null;
      const say = (bytes: Uint8Array | null): Promise<void> =>
        this.#kept.move(async (move) => {
          move.took(await this.#core.recovery.found(number, bytes));
        });
      await this.#withNewList(() => say(there)).catch((error: unknown) => {
        // By the newest list there is it names a place that is not on it: it is nothing of this person's.
        if (!hasCode(error, 'list_older')) throw error;
        return say(null);
      });
      // What is in it is read before anything goes there again.
      this.#doubtful.add(number);
    }
  }
  /** Something names a place behind the own list: the server is asked for that list, once in a look. */
  async #withNewList<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!hasCode(error, 'list_older') || this.#hasNewList) throw error;
      this.#hasNewList = true;
      await this.#readOwnList();
      return work();
    }
  }
  /** The server has none, or tells this device of none: then it does not take a new one either. */
  async #beginCopy(): Promise<void> {
    const { copy } = await this.#kept.move(async (move) =>
      move.took(await this.#core.recovery.begin(this.#now())),
    );
    try {
      await this.#post.turnCopy(copy);
    } catch (error) {
      if (isMoved(error)) throw new ServerFault(null, 'GET /chat-copy');
      throw error;
    }
  }
  /** False: the key has to be turned before anything is written. */
  async #opens(there: StoredCopy): Promise<boolean> {
    const self = this.#core.device.device;
    const key = there.keys.find(({ to }) => to === self);
    if (key === undefined) throw new ServerFault(null, 'GET /chat-copy');
    return this.#kept.move(async (move) => {
      const now = this.#now();
      const { copy } = await this.#core.recovery.state(now);
      const isLater =
        this.#note?.copy === there.copy && there.version > (copy?.version ?? Infinity);
      const open = async (): Promise<boolean> =>
        move.took(await this.#core.recovery.open(key.sealed, now)).opens;
      const opens = await open().catch((error: unknown) => {
        // A device that has gone since made this key, and nobody here heard of it before. No other will come: the
        // server waits for the next one, and this device makes it.
        if (there.isDue && isLater && hasCode(error, 'archive_older')) return false;
        throw error;
      });
      const isOld = async (): Promise<boolean> =>
        (await this.#core.recovery.state(now)).copy?.isKeyOld !== false;
      if (!opens || there.isDue || (await isOld())) return false;
      const bytes = there.fronts[0]?.bytes ?? null;
      const { front } = move.took(await this.#core.recovery.seen(bytes, now));
      this.#frontBytes = bytes?.length ?? 0;
      // What the front says may make the key an old one.
      if (await isOld()) return false;
      await this.#sees(move, there, front);
      const { state } = await this.#core.recovery.state(now);
      this.#wantsFront ||= state === 'stale' || front?.isDamaged === true;
      return true;
    });
  }
  async #sees(move: Move, there: StoredCopy, front: ArchiveFront | null): Promise<void> {
    if (this.#note?.copy !== there.copy) await this.#startNote(move, there, front !== null);
    const note = this.#note;
    if (note === null) return;
    // What is in them is believed no more. The server has them as somebody left them who has gone since, and who
    // that was and when it last wrote is known to nobody here. Each is read once, and what it lacks goes in again.
    if (note.version !== there.version) {
      for (const piece of [...this.#pieces.values()]) {
        if (piece.isGone === true) continue;
        this.#putPiece(move, { ...piece, isToCheck: true });
        this.#waits(move);
      }
      this.#lines.clear();
    }
    const data = front === null || front.isDamaged ? null : frontDataOf(front.data);
    this.#putNote(move, {
      ...note,
      version: there.version,
      highest: Math.max(note.highest, there.highest),
      base: data?.base ?? note.base,
      isBehind: front?.isBehind ?? note.isBehind,
      isDamaged: front?.isDamaged ?? note.isDamaged,
    });
    const named = new Map(front?.pieces.map(({ number, revision }) => [number, revision]));
    // One that was written and that no front names yet.
    for (let number = note.highest + 1; number <= there.highest; number += 1) {
      if (!named.has(number)) named.set(number, 1);
    }
    for (const [number, revision] of named) {
      if (revision > (this.#pieces.get(number)?.revision ?? 0)) this.#doubtful.add(number);
    }
  }
  /** A piece is of no use any more: what it had and stands here goes into the copy once more. */
  #fillAgain(move: Move): void {
    if (this.#note === null) return;
    const chats = this.#chatsToFill();
    if (chats.length > 0) {
      this.#putNote(move, { ...this.#note, fill: { chats, after: null } });
      this.#waits(move);
    }
    this.#isDue(true);
  }
  #chatsToFill(): Uuid[] {
    return [...this.#kept.chats.values()]
      .filter(({ kind }) => kind !== 'own')
      .toSorted((one, two) => (one.last?.time ?? 0) - (two.last?.time ?? 0))
      .map(({ chat }) => chat);
  }
  /** Another copy than the one this device knew: everything that is here is looked at once. */
  async #startNote(move: Move, there: StoredCopy, cameLater: boolean): Promise<void> {
    // An older version noted no more than that there was a return.
    const lacks = (await move.get('notes', RECALL)) as Lacks | true | null;
    await this.#clear(move);
    const chats = this.#chatsToFill();
    if (chats.length > 0) this.#waits(move);
    this.#putNote(move, {
      copy: there.copy,
      version: there.version,
      highest: 0,
      base: [],
      fill: chats.length === 0 ? null : { chats, after: null },
      cameAt: (cameLater || lacks !== null) && this.#note === null ? this.#now() : null,
      isBehind: false,
      isDamaged: false,
      ...(lacks === null || lacks === true ? {} : { lacks }),
    });
    this.#hasNotes = true;
  }
  #putNote(move: Move, note: CopyNote): void {
    this.#note = note;
    move.put('notes', COPY, '', 0, note);
  }
  async #forget(): Promise<void> {
    await this.#kept.move(async (move) => {
      await this.#clear(move);
      move.put('notes', COPY, '', 0, null);
      move.put('notes', WAITS, '', 0, null);
    });
    this.#waitsSince = null;
    this.#note = null;
    this.dueSince = null;
  }
  async #clear(move: Move): Promise<void> {
    for (const group of [PIECES, DUE, HELD, SAID]) {
      for (const { key } of await this.#kept.list('notes', group)) {
        move.put('notes', key, '', 0, null);
      }
    }
    for (const all of [this.#pieces, this.#at, this.#lines, this.#doubtful]) all.clear();
  }

  // Reading

  #knows(piece: PieceNote): void {
    const { number, ids } = piece;
    for (const [id] of this.#pieces.get(number)?.ids ?? []) {
      const at = this.#at.get(id);
      at?.delete(number);
      if (at?.size === 0) this.#at.delete(id);
    }
    this.#pieces.set(number, piece);
    for (const [id] of ids) this.#at.set(id, (this.#at.get(id) ?? new Set()).add(number));
  }
  #putPiece(move: Move, piece: PieceNote): void {
    move.put('notes', `${PIECES}/${String(piece.number)}`, PIECES, piece.number, piece);
    this.#knows(piece);
  }

  /** The people and the chats first, then the newest texts. */
  #wanted(): number[] {
    const version = this.#note?.version ?? 0;
    const again = [...this.#pieces.values()].filter(
      ({ closed }) => closed !== null && closed !== version,
    );
    return this.#inTurn(new Set([...this.#doubtful, ...again.map(({ number }) => number)]));
  }
  #toCheck(): number[] {
    const all = [...this.#pieces.values()].filter(({ isToCheck }) => isToCheck === true);
    return this.#inTurn(all.map(({ number }) => number));
  }
  #inTurn(numbers: Iterable<number>): number[] {
    const isBase = (number: number): number => Number(this.#note?.base.includes(number) === true);
    return [...numbers].toSorted((one, two) => isBase(two) - isBase(one) || two - one);
  }
  async #readPieces(isBaseAlone = false): Promise<void> {
    for (;;) {
      const all = this.#wanted();
      const wanted = isBaseAlone
        ? all.filter((number) => this.#note?.base.includes(number) === true)
        : all;
      if (wanted.length === 0 || this.#note === null) return;
      await this.#readSome(wanted);
    }
  }
  /** One request. */
  async #readSome(wanted: readonly number[]): Promise<void> {
    const [first] = wanted;
    const { copy } = this.#note ?? {};
    if (first === undefined || copy === undefined) return;
    const isAlone = this.#note?.base.includes(first) === true;
    const limit = isAlone ? 1 : CLIENT_PACE.copyPiecesAtOnce;
    const { pieces, more } = await this.#post.copyPieces(copy, first + 1, limit);
    // An answer that was cut short says nothing of those below its last one.
    const last = Math.min(first, pieces.at(-1)?.number ?? 1);
    const lowest = more || pieces.length === limit ? last : isAlone ? first : 1;
    const isAnswered = (number: number): boolean => number <= first && number >= lowest;
    for (const number of wanted.filter(isAnswered)) {
      const piece = pieces.find((one) => one.number === number) ?? null;
      await this.#take(number, piece);
    }
  }
  /**
   * After a new key, and after what waited: one request each time the copy has its turn. Each piece that was read is
   * noted, so a page that was closed goes on from there.
   */
  async #check(): Promise<void> {
    await this.#readSome(this.#toCheck());
    // What was missing already has waited for the last piece.
    if (this.#toCheck().length > 0 || this.#note?.fill != null) this.#isDue(false);
  }
  async #take(number: number, piece: StoredPiece | null): Promise<void> {
    const version = this.#note?.version ?? 0;
    const before = this.#pieces.get(number);
    const isNew = before === undefined || before.closed !== null;
    const take = (): Promise<void> =>
      this.#kept.move(async (move) => {
        if (piece === null) {
          if (this.#isOpen(number)) this.#fillAgain(move);
          this.#putPiece(move, { number, revision: 0, ids: [], closed: null, isGone: true });
          return;
        }
        const { revision, lines } = move.took(await this.#core.recovery.read(number, piece.bytes));
        this.#lines.set(number, { revision, lines });
        await this.#holds(move, { number, revision }, lines);
        const cameAt = this.#note?.cameAt ?? null;
        // Another device may have put in later what stood only there.
        if (cameAt !== null) await this.#takeOver(move, lines, cameAt, isNew);
      });
    try {
      await this.#withNewList(take);
    } catch (error) {
      if (piece === null || !(isClosedBy(error) || hasCode(error, 'list_older'))) throw error;
      await this.#kept.move((move) => {
        const ids = this.#pieces.get(number)?.ids ?? [];
        if (this.#isOpen(number)) this.#fillAgain(move);
        this.#putPiece(move, { number, revision: piece.revision, ids, closed: version });
        return Promise.resolve();
      });
    }
    this.#doubtful.delete(number);
  }
  /** What stood on the devices of before stands here from now on. Whatever is here already stays as it is. */
  async #takeOver(
    move: Move,
    all: readonly ArchiveLine[],
    cameAt: UnixSeconds,
    isNew: boolean,
  ): Promise<void> {
    const lines = all.filter(isKnown);
    const contacts = lines.flatMap((line) => (isNew && line.a === 'contact' ? [line.note] : []));
    if (contacts.length > 0) {
      const names = (await this.#recall(move, contacts)).flatMap(({ account, handle, name }) =>
        typeof handle === 'string' && typeof name === 'string' ? [{ account, handle, name }] : [],
      );
      await noteNames(move, names, this.#now());
    }
    recallChats(
      move,
      lines.flatMap((line) => (isNew && line.a === 'chat' ? [line.note] : [])),
    );
    for (const [at, line] of lines.entries()) {
      if (line.a !== 'text') continue;
      const chat = this.#kept.chatOf(line.line.chat);
      if ((await recallText(move, chat, line.line, at)) !== 'deleted') continue;
      // A later one is another device's, and stays in the copy.
      if (!isFromBefore(line.line, cameAt)) continue;
      const id = idOf(line);
      const due: DueNote = { id, key: line.line.message, mark: this.#newId() };
      move.put('notes', `${DUE}/${id}`, DUE, line.line.time, due);
      this.#waits(move);
      this.#isDue(false);
    }
  }
  /** In one go; one by one where the core says that one of them cannot be. It costs none of the others. */
  async #recall(move: Move, all: readonly OwnContactNote[]): Promise<readonly OwnContactNote[]> {
    try {
      move.took(await this.#core.lists.recall(all, false));
      return all;
    } catch (error) {
      if (!hasCode(error, 'malformed')) throw error;
      if (all.length <= 1) return [];
    }
    const taken: OwnContactNote[] = [];
    for (const one of all) taken.push(...(await this.#recall(move, [one])));
    return taken;
  }
  /** Those lines are in that piece now. What was deleted here meanwhile has to leave it. */
  async #holds(
    move: Move,
    { number, revision }: { number: number; revision: number },
    lines: readonly ArchiveLine[],
  ): Promise<void> {
    const ids = lines.map(inPiece);
    this.#putPiece(move, { number, revision, ids, closed: null });
    for (const [id] of ids) {
      const held = (await move.get('notes', `${HELD}/${id}`)) as DueNote | null;
      if (held === null) continue;
      move.put('notes', `${HELD}/${id}`, '', 0, null);
      move.put('notes', `${DUE}/${id}`, DUE, 0, held);
      this.#waits(move);
    }
  }
  /** The lines of a piece as the server has them. */
  async #linesOf(number: number): Promise<readonly ArchiveLine[]> {
    const known = this.#pieces.get(number);
    if (known === undefined || known.isGone === true) return [];
    const cached = this.#lines.get(number);
    if (cached?.revision === known.revision) return cached.lines;
    this.#doubtful.add(number);
    await this.#readPieces();
    // It was written over, and its lines go in again elsewhere.
    if (!this.#isOpen(number)) throw new ProtectedError('piece_in_doubt');
    const read = this.#lines.get(number);
    if (read === undefined || read.revision < known.revision) {
      throw new ServerFault(null, 'GET /chat-copy/pieces');
    }
    return read.lines;
  }

  // Writing

  /** In the transaction that changes something, for later. */
  async #noteChanges(move: Move): Promise<void> {
    if (this.#note === null) return;
    for (const { table, key, value } of [...move.changes.values()]) {
      if (table === 'notes' && key.startsWith('names/')) this.#isDue(true);
      // Another device may have had it, and may be gone since: only this one can still tell the copy.
      const taken = table === 'notes' && value === TAKEN_BACK ? textOfDeleted(key) : null;
      if (taken !== null) this.#putGone(move, idOf({ a: 'text', line: taken }), taken.message);
      if (table !== 'texts') continue;
      const line = value as Line | null;
      if (line?.type === 'text' && isInCopy(line)) {
        this.#putDue(move, line);
        continue;
      }
      const was = (await this.#kept.get('texts', key)) as Line | null;
      if (was?.type === 'text' && isInCopy(was))
        this.#putGone(move, idOfText(was), was.key, was.time);
    }
    if (move.chats.size > 0) this.#isDue(true);
  }
  #isDue(hasNotes: boolean): void {
    this.#hasNotes ||= hasNotes;
    if (this.dueSince !== null) return;
    this.dueSince = this.#now();
    this.#onDue();
  }
  #putDue(move: Move, row: TextRow & { content: ProtectedContent }): void {
    const id = idOfText(row);
    if (this.#hasSame(id, row)) return;
    const due: DueNote = { id, key: row.key, mark: this.#newId() };
    move.put('notes', `${DUE}/${id}`, DUE, row.time, due);
    this.#waits(move);
    this.#isDue(false);
  }
  /** Another device may have put it there, unseen by this one: the server is asked before that is settled. */
  #putGone(move: Move, id: string, key: string, time: UnixSeconds = this.#now()): void {
    if (!this.#at.has(id)) this.#isLooked = false;
    move.put('notes', `${DUE}/${id}`, DUE, time, { id, key, mark: this.#newId() });
    this.#waits(move);
    this.#isDue(false);
  }
  #hasSame(id: string, row: TextRow & { content: ProtectedContent }): boolean {
    const [number] = this.#at.get(id) ?? [];
    if (number === undefined) return false;
    const piece = this.#pieces.get(number);
    // One that does not open is of no use to anybody: what it had goes in again.
    if (piece === undefined || !this.#isOpen(number)) return false;
    const has = piece.ids.find(([one]) => one === id);
    return isThere(has?.[1], { a: 'text', line: lineOf(row) });
  }
  #hasTexts(): boolean {
    return [...this.#pieces.values()].some(({ ids }) => ids.some(([id]) => id.startsWith('text/')));
  }
  #hasClosed(): boolean {
    return [...this.#pieces.values()].some(({ closed }) => closed !== null);
  }

  /** What stood here before there was a copy: some texts more are noted. */
  async #fill(): Promise<void> {
    const { copyLinesAtOnce } = CLIENT_PACE;
    await this.#kept.move(async (move) => {
      const note = this.#note;
      if (note?.fill == null) return;
      const [chat, ...others] = note.fill.chats;
      if (chat === undefined) {
        this.#putNote(move, { ...note, fill: null });
        return;
      }
      const part = { after: note.fill.after ?? -Infinity, limit: copyLinesAtOnce };
      const lines = await this.#kept.lines(this.#kept.chatOf(chat), part);
      for (const { line } of lines) {
        if (line.type === 'text' && isInCopy(line)) this.#putDue(move, line);
      }
      const last = lines.at(-1)?.order ?? null;
      const isDone = lines.length < copyLinesAtOnce || last === null;
      const chats = isDone ? others : note.fill.chats;
      const fill = chats.length === 0 ? null : { chats, after: isDone ? null : last };
      this.#putNote(move, { ...note, fill });
    });
  }

  /** One request with what waits. False: nothing did. */
  async #write(): Promise<boolean> {
    let rows = await this.#kept.list('notes', DUE, { limit: CLIENT_PACE.copyLinesAtOnce });
    // What is missing is known once every piece was read.
    if (rows.length === 0 && this.#note?.fill != null && this.#toCheck().length === 0) {
      await this.#fill();
      return true;
    }
    const plan = new Plan(this.#note?.highest ?? 0, this.#frontBytes);
    const done: DueNote[] = [];
    const held: DueNote[] = [];
    const said = this.#hasNotes ? await this.#planNotes(plan) : [];
    if (plan.isFull) rows = [];
    for (const { due, row } of await this.#inOrder(rows)) {
      if (row?.type === 'text' && isInCopy(row) && due.id === idOfText(row)) {
        const line = { a: 'text', line: lineOf(row) } as const;
        if (!this.#hasSame(due.id, row) && !(await this.#planLine(plan, line, false))) break;
        done.push(due);
        continue;
      }
      if (!(await this.#planDrop(plan, due.id))) break;
      // A piece that does not open now may have it as well: once it opens it leaves that one too.
      (this.#hasClosed() ? held : done).push(due);
    }
    if (plan.pieces.size === 0 && !this.#wantsFront) {
      if (done.length + held.length + said.length === 0) return false;
      await this.#kept.move(async (move) => {
        await this.#settle(move, { done, held, said });
      });
      return true;
    }
    await this.#send(plan, { done, held, said });
    return true;
  }
  /** With the texts they name. Those of the same second stand as the chat has them: the copy knows no places. */
  async #inOrder(
    rows: readonly { order: number; value: unknown }[],
  ): Promise<{ due: DueNote; row: Line | null }[]> {
    const all: { due: DueNote; row: Line | null; time: number; place: number }[] = [];
    for (const { order, value } of rows) {
      const due = value as DueNote;
      const row = (await this.#kept.get('texts', due.key)) as Line | null;
      const place = row?.type === 'text' ? (row.place ?? Infinity) : Infinity;
      all.push({ due, row, time: order, place });
    }
    return all.sort(
      (one, two) => one.time - two.time || (one.place === two.place ? 0 : one.place - two.place),
    );
  }
  async #settle(move: Move, { done, held, said }: Settled): Promise<void> {
    for (const one of said) move.put('notes', `${SAID}/${one.id}`, SAID, 0, one);
    for (const due of [...done, ...held]) {
      const now = (await move.get('notes', `${DUE}/${due.id}`)) as DueNote | null;
      // It has changed once more since.
      if (now?.mark !== due.mark) continue;
      move.put('notes', `${DUE}/${due.id}`, '', 0, null);
      if (held.includes(due)) move.put('notes', `${HELD}/${due.id}`, HELD, 0, due);
    }
  }

  /** The people and the chats as they are now, where the copy says something else. */
  async #planNotes(plan: Plan): Promise<Said[]> {
    this.#hasNotes = false;
    const lines = await this.#kept.look(async () => {
      const all: ArchiveLine[] = [];
      const rows = [...this.#kept.chats.values()].filter(({ kind }) => kind !== 'own');
      const self = this.#core.device.account;
      const people = new Set(rows.flatMap((row) => row.people).filter((one) => one !== self));
      for (const account of people) {
        const contact = await this.#core.lists.contact(account, this.#now());
        const note = await contactNoteOf(this.#kept, contact);
        if (note !== null) all.push({ a: 'contact', note });
      }
      for (const row of rows) all.push({ a: 'chat', note: chatNoteOf(row, self) });
      return all;
    });
    const said: Said[] = [];
    for (const line of lines) {
      const id = idOf(line);
      const sum = sumOf(line);
      const before = (await this.#kept.get('notes', `${SAID}/${id}`)) as Said | null;
      const [there] = [...(this.#at.get(id) ?? [])].filter((one) => this.#isOpen(one));
      if (there !== undefined && before?.sum === sum) continue;
      // Another device knew it first. What this one thinks of it counts once it thinks something else.
      if (there === undefined || before !== null) {
        const has = there === undefined ? undefined : (await this.#mapOf(there)).get(id);
        const now = has === undefined ? line : joined(has, line);
        const isSame = has !== undefined && sumOf(has) === sumOf(now);
        if (!isSame && !(await this.#planLine(plan, now, true))) {
          this.#notesLater();
          break;
        }
      }
      said.push({ id, sum });
    }
    return said;
  }
  /** One request takes no more: the rest goes with the next. */
  #notesLater(): void {
    this.#hasNotes = true;
  }

  /** False: this request is full. */
  async #planLine(plan: Plan, given: ArchiveLine, isBase: boolean): Promise<boolean> {
    const id = idOf(given);
    const [there] = [...(this.#at.get(id) ?? [])].filter((one) => this.#isOpen(one));
    if (there === undefined) return this.#planNew(plan, id, given, isBase);
    const { copyPieceBytes } = CLIENT_PACE;
    const lines = plan.pieces.get(there) ?? (await this.#mapOf(there));
    const has = lines.get(id);
    const line = renewed(has, given);
    const isSmall = sizeOf([...new Map(lines).set(id, line).values()]) <= copyPieceBytes;
    if (isSmall || has === undefined || lines.size === 1 || sizeOf([line]) <= sizeOf([has])) {
      return this.#change(plan, there, id, line);
    }
    // It has become too long for that piece. It goes into another one with the same request, or not yet.
    if (!(await this.#change(plan, there, id, null))) return false;
    // Where another large one does not fit into the request as well, a new one does.
    if ((await this.#planNew(plan, id, line, isBase)) || plan.add(id, line, isBase)) return true;
    await this.#change(plan, there, id, has);
    return false;
  }
  /** Of a line that stands in no piece of this request. False: this request is full. */
  async #planNew(plan: Plan, id: string, line: ArchiveLine, isBase: boolean): Promise<boolean> {
    const base = this.#note?.base ?? [];
    const size = sizeOf([line]);
    const isRight = (number: number): boolean =>
      isBase ? base.includes(number) || plan.base.has(number) : !base.includes(number);
    const numbers = [...this.#pieces.keys(), ...plan.pieces.keys()].filter(
      (number) => isRight(number) && !(plan.base.has(number) && !isBase) && this.#isOpen(number),
    );
    // Texts go to the newest one alone: the order in which they came is the order of the pieces.
    const last = Math.max(0, ...numbers);
    for (const number of isBase ? [...new Set(numbers)] : last > 0 ? [last] : []) {
      const lines = plan.pieces.get(number) ?? (await this.#mapOf(number));
      if (sizeOf([...lines.values()]) + size > CLIENT_PACE.copyPieceBytes) continue;
      return this.#change(plan, number, id, line);
    }
    return plan.add(id, line, isBase);
  }
  #isOpen(number: number): boolean {
    const piece = this.#pieces.get(number);
    return piece === undefined || (piece.closed === null && piece.isGone !== true);
  }
  async #planDrop(plan: Plan, id: string): Promise<boolean> {
    for (const number of this.#at.get(id) ?? []) {
      if (this.#isOpen(number) && !(await this.#change(plan, number, id, null))) return false;
    }
    return true;
  }
  async #change(
    plan: Plan,
    number: number,
    id: string,
    line: ArchiveLine | null,
  ): Promise<boolean> {
    if (!plan.pieces.has(number)) {
      const lines = await this.#mapOf(number);
      if (plan.isFull || !plan.hasRoomFor(...lines.values(), ...(line === null ? [] : [line]))) {
        return false;
      }
      plan.pieces.set(number, lines);
    }
    const lines = plan.pieces.get(number);
    if (line !== null && plan.pieces.size > 1 && !plan.hasRoomFor(line)) return false;
    if (line === null) lines?.delete(id);
    else lines?.set(id, line);
    return true;
  }
  async #mapOf(number: number): Promise<Map<string, ArchiveLine>> {
    return new Map((await this.#linesOf(number)).map((line) => [inPiece(line)[0], line]));
  }

  async #send(plan: Plan, settled: Settled): Promise<void> {
    const note = this.#note;
    if (note === null) return;
    const base = [...new Set([...note.base, ...plan.base])];
    const changed = [...plan.pieces].map(([number, lines]) => ({
      ...{ number, lines: [...lines.values()] },
      revision: (this.#pieces.get(number)?.revision ?? 0) + 1,
    }));
    const names = Object.fromEntries(await this.#names());
    const data = JSON.stringify({ v: LAYOUT, base, names } satisfies FrontData);
    const [pieces, front] = await this.#kept
      .move(async (move) => {
        const now = this.#now();
        const all: ArchivePiece[] = [];
        for (const one of changed) all.push(move.took(await this.#core.recovery.piece(one, now)));
        return [all, move.took(await this.#core.recovery.front(data, now))] as const;
      })
      .catch((error: unknown) => {
        if (hasCode(error, 'archive_full')) this.#isFull = true;
        throw error;
      });
    this.#isFull = false;
    try {
      // Always in one request: a piece that no front names yet is lost to everybody when this device is.
      await this.#post.writeCopy([...pieces, front]);
    } catch (error) {
      // Whatever of it is there is read first.
      for (const { number } of changed) this.#doubtful.add(number);
      this.#notesLater();
      throw error;
    }
    await this.#kept.move(async (move) => {
      move.took(await this.#core.recovery.taken(front.revision));
      for (const { number, revision, lines } of changed) {
        this.#lines.set(number, { revision, lines });
        const ids = lines.map(inPiece);
        this.#putPiece(move, { number, revision, ids, closed: null });
      }
      const highest = Math.max(note.highest, ...changed.map(({ number }) => number));
      this.#putNote(move, {
        ...(this.#note ?? note),
        ...{ base, highest },
        // What this device has is in the copy now. One that came later goes on saying what it lacks.
        ...(note.cameAt !== null ? {} : { isBehind: false, isDamaged: false }),
      });
      await this.#settle(move, settled);
    });
    this.#wantsFront = false;
    this.#frontBytes = front.bytes.length;
    this.#keepFew([...changed.map(({ number }) => number), ...base]);
  }
  /** The lines of a few pieces stay in the memory. */
  #keepFew(used: readonly number[]): void {
    for (const number of this.#lines.keys()) if (!used.includes(number)) this.#lines.delete(number);
  }
}

/** What one request is to write: pieces with all their lines. */
class Plan {
  readonly pieces = new Map<number, Map<string, ArchiveLine>>();
  /** New ones that hold people and chats. */
  readonly base = new Set<number>();
  #highest: number;
  /** How large the front was that is there now: the next one goes along, and names a few more. */
  readonly #frontBytes: number;
  constructor(highest: number, frontBytes: number) {
    this.#highest = highest;
    this.#frontBytes = frontBytes;
  }
  /** One piece goes with its front however large the two are; others only while all of it fits. */
  hasRoomFor(...lines: ArchiveLine[]): boolean {
    if (this.pieces.size === 0) return true;
    const there = [...this.pieces.values()].reduce(
      (sum, one) => sum + sizeOf([...one.values()]),
      0,
    );
    return there + sizeOf(lines) + this.#frontBytes <= CLIENT_PACE.copyWriteBytes;
  }
  get isFull(): boolean {
    return this.pieces.size >= CLIENT_PACE.copyPiecesPerWrite;
  }
  /** Begins a new piece with that line. */
  add(id: string, line: ArchiveLine, isBase: boolean): boolean {
    if (this.isFull || !this.hasRoomFor(line)) return false;
    this.#highest += 1;
    this.pieces.set(this.#highest, new Map([[id, line]]));
    if (isBase) this.base.add(this.#highest);
    return true;
  }
}

/** The client's part of a front. Another device of this person wrote it, maybe one with a newer version. */
function frontDataOf(text: string): FrontData | null {
  try {
    const { v, base, names } = JSON.parse(text) as Partial<FrontData>;
    if (v !== LAYOUT || !Array.isArray(base) || typeof names !== 'object') return null;
    const isNumber = (one: unknown): boolean =>
      Number.isInteger(one) && Number(one) > 0 && Number(one) <= PROTECTED_LIMITS.turnMax;
    return { v, base: base.filter(isNumber), names };
  } catch {
    return null;
  }
}
