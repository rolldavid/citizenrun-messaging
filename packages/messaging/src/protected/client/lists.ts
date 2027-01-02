import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type { ProtectedCore, UnixSeconds, Uuid, Hash } from '../types.ts';
import { stepAfter } from './errors.ts';
import type { Kept, Move } from './kept.ts';
import { checkable } from './log-keys.ts';
import { ServerFault } from './post.ts';
import type { KnownList, PeopleOfChat, PersonsLists, Post } from './post.ts';
import { keyOfNote } from './rows.ts';
import type { ChatRow, NoteRow, WaitReason } from './rows.ts';
import { inParts } from './rests.ts';
import { unsureAfterKeys } from './unsure.ts';

/** What came of learning somebody's list. */
export type Learned = 'known' | 'held' | 'stopped';

/** `people`: those of whom there is something new. `room`: everybody. */
type Moved = { people: PeopleOfChat['people']; room: PeopleOfChat };

const held = (before: Learned): Learned => (before === 'stopped' ? before : 'held');

/** Who is in the groups of this device, as the server said it last. */
export type RoomsKept = {
  of: (chat: Uuid) => Promise<PeopleOfChat | null>;
  heard: (move: Move, chat: Uuid, room: PeopleOfChat) => void;
};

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
  readonly #rooms: RoomsKept;
  /** Whose newest list this device could not take the last time it asked. */
  readonly #refused = new Set<Uuid>();
  /** Those of them for whom the server failed, and gave no list at all. */
  readonly #unanswered = new Set<Uuid>();
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    now: () => UnixSeconds;
    ownMoved: () => Promise<void>;
    hasOtherKeys: (move: Move, chat: Uuid) => Promise<void>;
    rooms: RoomsKept;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#ownMoved = input.ownMoved;
    this.#hasOtherKeys = input.hasOtherKeys;
    this.#rooms = input.rooms;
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
   * The people of a group of whom something moved, with those this device knows: a thousand are not read again
   * because one has come. `isRoom`: whoever is invited raises no number, so it is asked as if one thing less were
   * known. Null: all of them have to be asked for.
   */
  async #moved(chat: Uuid, isRoom: boolean): Promise<Moved | 'nothing' | null> {
    const before = await this.#rooms.of(chat);
    const since = before === null ? 0 : before.lists - (isRoom ? 1 : 0);
    if (before === null || since < 1) return null;
    const news = await this.#post.people(chat, since, true);
    if (news === null) return 'nothing';
    const { moved, people, ...rest } = news;
    if (moved === null) return { people, room: news };
    const all = new Map(before.people.map((one) => [one.account, one]));
    for (const account of moved.gone) all.delete(account);
    for (const one of people) all.set(one.account, one);
    const self = this.#core.device.account;
    const isOther = before.people.find(({ account }) => account === self)?.role;
    // Whoever leads from now on hears more of the others than before.
    if (all.size !== moved.count || all.get(self)?.role !== isOther) return null;
    return { people, room: { ...rest, people: [...all.values()] } };
  }
  /** Null: nothing moved since. */
  async #peopleOf(
    was: ChatRow | undefined,
    chat: Uuid,
    { isAgain, isBehind, isRoom }: { isAgain: boolean; isBehind: boolean; isRoom: boolean },
  ): Promise<Moved | null> {
    if (was?.kind === 'group' && !isAgain && !isBehind) {
      const moved = await this.#moved(chat, isRoom);
      if (moved !== null) return moved === 'nothing' ? null : moved;
    }
    const isAll = isAgain || was?.kind === 'group';
    const news = await this.#post.people(chat, isAll ? 0 : (was?.lists ?? 0));
    return news && { people: news.people, room: news };
  }

  /**
   * Reads what is new of a chat's people. Everything counts as new when `isAgain`. A list that cannot be
   * taken is asked for again the next time. `isBehind`: the server says they changed and has nothing newer
   * than the number this device goes by, as after it was set back to an earlier day. Its number counts
   * then, also a lower one. Of the lists themselves the core takes none that is older. `isRoom`: of a group,
   * whose invitations raise no number, the people are asked for once more, and no list that is known.
   */
  async read(chat: Uuid, isAgain = false, isBehind = false, isRoom = false): Promise<Learned> {
    const was = this.#kept.chats.get(chat);
    const answer = await this.#peopleOf(was, chat, { isAgain, isBehind, isRoom });
    if (answer === null) {
      if (!isAgain && was !== undefined) await this.#isNewest(was);
      return 'known';
    }
    const { room: news } = answer;
    const wanted: KnownList[] = [];
    for (const { account, identity, number } of answer.people) {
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
    const isGroup = was?.kind === 'group';
    const all = await this.learn(wanted);
    // In a group nobody is held up by the list of one person: the core says what waits for it.
    const learned = isGroup ? 'known' : all;
    if (learned === 'known' && was !== undefined) {
      // Read for the people it had then. Of others nothing is known by it.
      await this.#kept.still(was, async (move, row) => {
        if (row.lists > news.lists && !isBehind) return;
        if (isBehind) move.changeChat(chat, { newestLists: news.lists });
        move.changeChat(chat, { lists: news.lists, wantsChange: true });
        if (isGroup) this.#rooms.heard(move, chat, news);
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
    const learned = await this.learn([await this.#known(account)]);
    const { identity } = await this.#known(account);
    return identity === null && learned === 'known' ? null : learned;
  }

  async learn(wanted: readonly KnownList[]): Promise<Learned> {
    const { peoplePerRequest } = PROTECTED_LIMITS;
    let worst: Learned = 'known';
    for (let at = 0; at < wanted.length; at += peoplePerRequest) {
      const part = wanted.slice(at, at + peoplePerRequest);
      const doubtful: KnownList[] = [];
      const ask = (some: readonly KnownList[]) => this.#post.lists(some);
      const { given: first, alone, left, refusal } = await inParts(part, ask);
      if (first.length === 0 && part.length > 0) throw refusal ?? new ServerFault();
      // Whose list cannot be read is not written to for now. Nobody else has to wait for it.
      const broken = first.flatMap((answer) => answer.broken);
      for (const account of [...[...alone, ...left].map((one) => one.account), ...broken]) {
        this.#noAnswerFor(account);
        worst = held(worst);
      }
      for (const person of first.flatMap(({ lists }) => lists)) {
        const learned = await this.#take(person);
        if (learned === 'stopped') worst = learned;
        if (learned === 'held')
          doubtful.push({ account: person.account, identity: null, number: 0 });
      }
      // An answer that does not fit is asked for once more, from the beginning.
      if (doubtful.length === 0) continue;
      const again = await this.#post.lists(doubtful);
      for (const account of again.broken) {
        this.#noAnswerFor(account);
        worst = held(worst);
      }
      for (const person of again.lists) {
        const learned = await this.#take(person);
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

  #take(person: PersonsLists): Promise<Learned> {
    this.#unanswered.delete(person.account);
    return this.#kept.move(async (move) => {
      try {
        const now = this.#now();
        const before = await this.#core.lists.contact(person.account, now);
        const { account, entries, handle } = person;
        const proof = checkable(person.proof);
        const given = { account, entries, proof, handle: proof === null ? null : handle, now };
        const { contact } = move.took(await this.#core.lists.learn(given));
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
}
