import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type { ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import { stepAfter } from './errors.ts';
import type { Kept } from './kept.ts';
import type { KnownList, PersonsLists, Post } from './post.ts';

/** What came of learning somebody's list. */
export type Learned = 'known' | 'held' | 'stopped';

/** The lists of the people this device writes to. The core judges them; this only carries them. */
export class Lists {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  /** Another device of this person changed the own list. */
  readonly #ownMoved: () => Promise<void>;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    now: () => UnixSeconds;
    ownMoved: () => Promise<void>;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#ownMoved = input.ownMoved;
  }

  async #known(account: Uuid): Promise<KnownList> {
    const { list } = await this.#core.lists.contact(account, this.#now());
    return { account, identity: list?.identity ?? null, number: list?.number ?? 0 };
  }

  /**
   * Reads what is new of a chat's people. Everything counts as new when `isAgain`. A list that cannot be
   * taken is asked for again the next time.
   */
  async read(chat: Uuid, isAgain = false): Promise<Learned> {
    const since = isAgain ? 0 : (this.#kept.chats.get(chat)?.lists ?? 0);
    const news = await this.#post.people(chat, since);
    if (news === null) return 'known';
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
    if (learned === 'known') {
      await this.#kept.move(async (move) => {
        const row = move.chat(chat);
        if (row === null) return;
        move.changeChat(chat, { lists: news.lists, wantsChange: true });
        if (row.status === null || row.status.state === 'broken') return;
        const absent = news.people.flatMap(({ account, absent: devices }) =>
          devices.map((device) => ({ account, device })),
        );
        await this.#kept.open(chat);
        // The server does not say yet whether an account is closed for good, so none counts as closed.
        const stopped = news.people
          .filter((person) => person.isClosed)
          .map(({ account }) => ({ account, isClosed: false }));
        const { status } = move.took(
          await this.#core.chats.absent(chat, absent, this.#now(), stopped),
        );
        move.changeChat(chat, { status });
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
      for (const person of await this.#post.lists(part)) {
        const learned = await this.#take(person);
        if (learned === 'stopped') worst = learned;
        if (learned === 'held')
          doubtful.push({ account: person.account, identity: null, number: 0 });
      }
      // An answer that does not fit is asked for once more, from the beginning.
      if (doubtful.length === 0) continue;
      for (const person of await this.#post.lists(doubtful)) {
        const learned = await this.#take(person);
        if (learned !== 'known' && worst !== 'stopped') worst = learned;
      }
    }
    return worst;
  }

  #take(person: PersonsLists): Promise<Learned> {
    return this.#kept.move(async (move) => {
      try {
        const input = { ...person, now: this.#now() };
        const { contact } = move.took(await this.#core.lists.learn(input));
        return contact.state === 'fraud' ? 'stopped' : 'known';
      } catch (error) {
        if (!(error instanceof ProtectedError)) throw error;
        const step = stepAfter(error.code);
        if (step === 'locked') throw error;
        return step === 'stop' ? 'stopped' : 'held';
      }
    });
  }
}
