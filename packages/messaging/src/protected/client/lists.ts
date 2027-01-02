import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type { LogProof, ProtectedCore, UnixSeconds, Uuid, Hash } from '../types.ts';
import { stepAfter } from './errors.ts';
import type { Kept, Move } from './kept.ts';
import { askedOf, putAsked } from './asked.ts';
import { namesOf, noteNames, plainHandle } from './names.ts';
import { PostError, ServerFault } from './post.ts';
import type { KnownList, PersonsLists, Post } from './post.ts';
import { keyOfNote } from './rows.ts';
import type { ChatRow, NoteRow, WaitReason } from './rows.ts';
import { inParts } from './rests.ts';
import { unsureAfterKeys } from './unsure.ts';

/** What came of learning somebody's list. */
export type Learned = 'known' | 'held' | 'stopped';

/** What the log said of somebody when it was asked. `isHandleProved`: null where nobody asked for the handle. */
export type Checked = { isListProved: boolean; isHandleProved: boolean | null };

const held = (before: Learned): Learned => (before === 'stopped' ? before : 'held');

/** The lists of the people this device writes to. The core judges them; this only carries them. */
export class Lists {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  /** Another device of this person changed the own list. */
  readonly #ownMoved: () => Promise<void>;
  /** Somebody has other keys in this chat of two, perhaps those of before. */
  readonly #hasOtherKeys: (move: Move, chat: Uuid) => Promise<void>;
  /** Whose newest list this device could not take the last time it asked. */
  readonly #refused = new Set<Uuid>();
  /** Those of them for whom the server failed, and gave no list at all. */
  readonly #unanswered = new Set<Uuid>();
  /** Whether this application has the keys of the log: without them nothing in a proof can be checked. */
  readonly #hasLog: boolean;
  /** The log confirmed something about this person. */
  readonly #onProof: (account: Uuid) => void;
  /** What the core says of a chat may be another thing now. */
  readonly #standsAgain: (move: Move, chat: ChatRow) => Promise<void>;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    now: () => UnixSeconds;
    hasLog: boolean;
    onProof: (account: Uuid) => void;
    standsAgain: (move: Move, chat: ChatRow) => Promise<void>;
    ownMoved: () => Promise<void>;
    hasOtherKeys: (move: Move, chat: Uuid) => Promise<void>;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#ownMoved = input.ownMoved;
    this.#hasOtherKeys = input.hasOtherKeys;
    this.#hasLog = input.hasLog;
    this.#onProof = input.onProof;
    this.#standsAgain = input.standsAgain;
  }

  /** The first of them whose list is waited for, and whether it is this device's clock that is wrong. */
  waitedFor(people: readonly Uuid[]): { reason: WaitReason; account: Uuid | null } {
    const account = people.find((one) => this.#refused.has(one)) ?? null;
    const isAhead = account !== null && this.#kept.fromAhead.has(account);
    return {
      reason: isAhead && this.#kept.isClockWrong ? 'clock_wrong' : 'lists_missing',
      account,
    };
  }

  /** The server failed on the list of this person: that may be over at any time. */
  isUnanswered(account: Uuid): boolean {
    return this.#unanswered.has(account);
  }
  #noAnswerFor(account: Uuid): void {
    this.#refused.add(account);
    this.#unanswered.add(account);
  }

  async #known(account: Uuid): Promise<KnownList> {
    const { list } = await this.#core.lists.contact(account, this.#now());
    return { account, identity: list?.identity ?? null, number: list?.number ?? 0 };
  }

  /** The server has nothing newer than this device: what somebody named may come later. */
  #isNewest(was: ChatRow): Promise<boolean> {
    return this.#kept.still(was, (move, now) => {
      // It may have been named, or a text may have told of it, after the server had answered.
      const isSame = now.newestLists === was.newestLists && now.lists === was.lists;
      if (isSame && now.newestLists > now.lists) {
        move.changeChat(now.chat, { newestLists: now.lists });
      }
      return Promise.resolve();
    });
  }

  /**
   * Reads what is new of a chat's people. Everything counts as new when `isAgain`. A list that cannot be
   * taken is asked for again the next time. `isBehind`: the server says they changed and has nothing newer
   * than the number this device goes by, as after it was set back to an earlier day. Its number counts
   * then, also a lower one. Of the lists themselves the core takes none that is older.
   */
  async read(chat: Uuid, isAgain = false, isBehind = false): Promise<Learned> {
    const was = this.#kept.chats.get(chat);
    const since = isAgain ? 0 : (was?.lists ?? 0);
    const news = await this.#post.people(chat, since);
    if (news === null) {
      if (!isAgain && was !== undefined) await this.#isNewest(was);
      return 'known';
    }
    const wanted: KnownList[] = [];
    for (const { account, identity, number } of news.people) {
      if (number === null) continue;
      if (account === this.#core.device.account) {
        const own = await this.#core.lists.own(this.#now());
        if (own?.identity !== identity || own.number !== number) await this.#ownMoved();
        continue;
      }
      const known = await this.#known(account);
      // A new identity counts from 1 again, so its number may be the one that is known.
      if (known.identity !== identity || known.number !== number || isAgain) {
        wanted.push(known);
      }
    }
    const learned = await this.learn(wanted);
    if (learned === 'known' && was !== undefined) {
      // Read for the people it had then. Of others nothing is known by it.
      await this.#kept.still(was, async (move, row) => {
        if (row.lists > news.lists && !isBehind) return;
        if (isBehind) move.changeChat(chat, { newestLists: news.lists });
        move.changeChat(chat, { lists: news.lists, wantsChange: true });
        if (row.status === null || row.status.state === 'broken') return;
        const absent = news.people.flatMap(({ account, absent: devices }) =>
          devices.map((device) => ({ account, device })),
        );
        await this.#kept.open(chat);
        const stopped = news.people.flatMap((person) =>
          person.stopped === null
            ? []
            : [{ account: person.account, isClosed: person.stopped === 'closed' }],
        );
        const { status } = move.took(
          await this.#core.chats.absent(chat, absent, this.#now(), stopped),
        );
        move.stands(chat, status);
      });
    }
    return learned;
  }

  /** Before the first chat with somebody. Null: this person has no protected device. */
  async meet(account: Uuid): Promise<Learned | null> {
    const learned = await this.learn([await this.#known(account)], true);
    const { identity } = await this.#known(account);
    return identity === null && learned === 'known' ? null : learned;
  }

  /**
   * Asks the log about people this device knows. Whoever is not in the answer is not in what this gives either, and
   * neither is one whose list made no sense.
   */
  async check(people: readonly Uuid[], withHandles: boolean): Promise<Map<Uuid, Checked>> {
    const known = await Promise.all(people.map((account) => this.#known(account)));
    const ask = (some: readonly KnownList[]) =>
      this.#post.lists(some, { proofs: true, handles: withHandles });
    const { given, refusal } = await inParts(known, ask);
    if (given.length === 0 && refusal !== null) throw refusal;
    const said = new Map<Uuid, Checked>();
    for (const person of given.flatMap(({ lists }) => lists)) {
      if (people.includes(person.account)) {
        said.set(person.account, await this.#hold(person, withHandles));
      }
    }
    return said;
  }
  async #hold(person: PersonsLists, withHandle: boolean): Promise<Checked> {
    const said: Checked = { isListProved: false, isHandleProved: withHandle ? false : null };
    await this.#take(person, withHandle, said);
    return said;
  }
  /** What the log has of the own list. Whatever goes wrong with it is silence. */
  async ownProof(): Promise<LogProof | null> {
    if (!this.#hasLog) return null;
    const { account } = this.#core.device;
    const own = await this.#core.lists.own(this.#now());
    const known = { account, identity: own?.identity ?? null, number: own?.number ?? 0 };
    return ownProofOf(this.#post, known);
  }

  /** `isFirst`: somebody this person begins a chat with. Then the handle is asked for as well. */
  async learn(wanted: readonly KnownList[], isFirst = false): Promise<Learned> {
    const { peoplePerRequest } = PROTECTED_LIMITS;
    let worst: Learned = 'known';
    for (let at = 0; at < wanted.length; at += peoplePerRequest) {
      const part = wanted.slice(at, at + peoplePerRequest);
      const doubtful: KnownList[] = [];
      const isNamed = isFirst && (await this.#areNamed(part));
      const proofs = this.#hasLog;
      const ask = (some: readonly KnownList[]) =>
        this.#post.lists(some, { proofs, handles: proofs && isNamed });
      const { given: first, alone, left, refusal } = await inParts(part, ask);
      if (first.length === 0 && part.length > 0) throw refusal ?? new ServerFault();
      // Whose list cannot be read is not written to for now. Nobody else has to wait for it.
      const broken = first.flatMap((answer) => answer.broken);
      for (const account of [...[...alone, ...left].map((one) => one.account), ...broken]) {
        this.#noAnswerFor(account);
        worst = held(worst);
      }
      for (const person of first.flatMap(({ lists }) => lists)) {
        const learned = await this.#take(person, proofs && isNamed);
        if (learned === 'stopped') worst = learned;
        if (learned === 'held')
          doubtful.push({ account: person.account, identity: null, number: 0 });
      }
      // An answer that does not fit is asked for once more, from the beginning.
      if (doubtful.length === 0) continue;
      const again = await ask(doubtful);
      for (const account of again.broken) {
        this.#noAnswerFor(account);
        worst = held(worst);
      }
      for (const person of again.lists) {
        const learned = await this.#take(person, proofs && isNamed);
        if (learned !== 'known' && worst !== 'stopped') worst = learned;
      }
    }
    return worst;
  }

  /** Where it stands is where this device had read to, whatever time a text or the server says. */
  async #noteNewKeys(
    move: Move,
    by: Uuid,
    { was, now }: { was: Hash | null; now: Hash | null },
    at: UnixSeconds,
  ): Promise<void> {
    for (const { chat, kind, people, status, outside } of this.#kept.chats.values()) {
      // A device that came back has the texts of before, and is in none of its chats yet.
      const stands = status ?? outside;
      if (stands === null || !people.includes(by)) continue;
      // No two lines have the same order, also when several people have new ones at once.
      const place = stands.place + 0.25 + people.indexOf(by) / 20_000;
      const isPair = kind === 'dm' && by !== this.#core.device.account;
      if (isPair) await unsureAfterKeys(move, chat, { was, now });
      const note: NoteRow = { type: 'new_keys', chat, place, at, by, was };
      move.put('texts', keyOfNote(note), chat, note.place, note);
      if (isPair) await this.#hasOtherKeys(move, chat);
    }
  }

  async #areNamed(people: readonly KnownList[]): Promise<boolean> {
    const names = await Promise.all(people.map(({ account }) => namesOf(this.#kept, account)));
    return names.some((one) => one !== null);
  }
  #isInPair(account: Uuid): boolean {
    return [...this.#kept.chats.values()].some(
      ({ kind, people }) => kind === 'dm' && people.includes(account),
    );
  }

  /**
   * The handle that is held against the log is the one on the screen, and no other that the server names. When it
   * names another one, somebody has most often changed theirs: the screen gets that one, once. Is the next one the
   * screen shows another again, it is asked for as it stands, and confirmed by nothing.
   */
  async #handleOf(
    move: Move,
    { account, handle }: PersonsLists,
  ): Promise<{ handle: string; proof: LogProof | null } | null> {
    const names = await namesOf(move, account);
    if (names === null) return null;
    const shown = plainHandle(names.now.handle);
    if (handle === null || handle.handle === shown) {
      return { handle: shown, proof: handle?.proof ?? null };
    }
    const asked = await askedOf(move, account);
    if (asked.told === handle.handle) return { handle: shown, proof: null };
    const now = { account, handle: handle.handle, name: names.now.name };
    await noteNames(move, [now], this.#now());
    putAsked(move, account, { ...asked, told: handle.handle });
    return handle;
  }

  /** `said` is filled in where somebody asks for it. */
  #take(person: PersonsLists, withHandle: boolean, said: Checked | null = null): Promise<Learned> {
    this.#unanswered.delete(person.account);
    return this.#kept.move(async (move) => {
      try {
        const now = this.#now();
        const before = await this.#core.lists.contact(person.account, now);
        const { account, entries } = person;
        // What nothing here can check is left out: the core refuses a list with a proof beside it then.
        const proof = this.#hasLog ? person.proof : null;
        const handle = withHandle && this.#hasLog ? await this.#handleOf(move, person) : null;
        const given = { account, entries, proof, handle, now };
        const { contact, isProved } = move.took(await this.#core.lists.learn(given));
        if (this.#hasLog) {
          const isHandleProved = handle === null ? null : contact.log?.isHandleOpen === false;
          const proven = handle?.handle;
          if (said !== null) Object.assign(said, { isListProved: isProved, isHandleProved });
          if (isProved) this.#onProof(account);
          // A proof that names an entry of before is one as well: that list is late, and looked at again soon.
          const isConfirmed = isProved && contact.log?.says === 'agrees';
          const asked = await askedOf(move, account);
          // Where the handle counts as well, a look at the list alone is no whole one.
          if (handle !== null || said !== null || (isProved && !this.#isInPair(account))) {
            const doubts = isConfirmed ? 0 : asked.doubts + 1;
            const confirmed = isHandleProved === true ? proven : asked.handle;
            const handle = confirmed ?? null;
            const vainSince = isConfirmed ? null : (asked.vainSince ?? now);
            const is = { ...asked, at: now, doubts, handle, wroteAt: null, vainSince };
            putAsked(move, account, is);
          }
          if ((before.log?.says === 'differs') !== (contact.log?.says === 'differs')) {
            await this.standAgain(move, account);
          }
        }
        this.#kept.fromAhead.delete(person.account);
        this.#refused.delete(person.account);
        const { identityChangedAt } = contact;
        const was = before.list?.identity ?? null;
        const is = contact.list?.identity ?? null;
        if (identityChangedAt !== null && is !== was) {
          await this.#noteNewKeys(move, person.account, { was, now: is }, now);
        }
        return contact.state === 'fraud' ? 'stopped' : 'known';
      } catch (error) {
        if (!(error instanceof ProtectedError)) throw error;
        this.#refused.add(person.account);
        if (error.code === 'list_ahead') this.#kept.fromAhead.add(person.account);
        else this.#kept.fromAhead.delete(person.account);
        const step = stepAfter(error.code);
        if (step === 'locked') throw error;
        return step === 'stop' ? 'stopped' : 'held';
      }
    });
  }

  /** The log has said something else of this person than before: a chat of two may stand, or go on. */
  async standAgain(move: Move, account: Uuid): Promise<void> {
    for (const row of this.#kept.chats.values()) {
      if (row.kind === 'own' || row.status === null || !row.people.includes(account)) continue;
      await this.#standsAgain(move, move.chat(row.chat) ?? row);
    }
  }
}

/** Of an account the log is asked for like any other, by whoever it belongs to. */
export async function ownProofOf(post: Post, known: KnownList): Promise<LogProof | null> {
  try {
    const { lists } = await post.lists([known], { proofs: true, handles: false });
    return lists.find(({ account }) => account === known.account)?.proof ?? null;
  } catch (error) {
    // Without a connection, or with a session that is over, the question after this one fails as well.
    if (error instanceof PostError) return null;
    throw error;
  }
}
