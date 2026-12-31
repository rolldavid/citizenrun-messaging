import type { Uuid } from '../types.ts';
import { errorOf } from './http-post.ts';
import type { Kept, Move } from './kept.ts';
import { PostError, stopsAll } from './post.ts';
import type { Post } from './post.ts';
import type { Rests } from './rests.ts';
import { isPair } from './rows.ts';

/**
 * `people`: who was in the chat of two when this was said. Said of somebody else it is not told any more.
 * Null in a chat of another kind.
 */
type About = { chat: Uuid; people: readonly Uuid[] | null };
/** What the server still has to be told beside texts and changes. It is stored, and tried again quietly. */
export type Errand =
  /** The bytes of an own text that was taken away. */
  | { do: 'clear'; chat: Uuid; message: Uuid; token: Uint8Array }
  | { do: 'report'; id: Uuid; person: Uuid }
  | { do: 'block'; person: Uuid; isBlocked: boolean }
  /** This person has read up to that text of the other one. */
  | ({ do: 'read'; message: Uuid } & About)
  /** This person has deleted the chat up to that place. */
  | ({ do: 'cleared'; place: number } & About)
  /** This person has accepted the other one before, and the server asks once more. */
  | ({ do: 'accept'; conversation?: Uuid | null } & About);

type Without<E, K extends PropertyKey> = E extends unknown ? Omit<E, K> : never;
/** As it is made: who is in the chat is looked up here, and by nobody else. */
type NewErrand = Without<Errand, 'people'>;

const GROUP = 'errands';
const keyOf = (errand: Errand): string => {
  switch (errand.do) {
    case 'clear':
      return `clear/${errand.message}`;
    case 'report':
      return `report/${errand.id}`;
    case 'block':
      // The last word about somebody counts.
      return `block/${errand.person}`;
    case 'read':
    case 'cleared':
    case 'accept':
      // The furthest one is told; the one before it says nothing any more.
      return `${errand.do}/${errand.chat}`;
  }
};
export function putErrand(move: Move, made: NewErrand): void {
  let errand: Errand;
  if ('person' in made || made.do === 'clear') errand = made;
  else {
    const row = move.chat(made.chat);
    errand = { ...made, people: row?.kind === 'dm' ? row.people : null };
  }
  move.put('notes', keyOf(errand), GROUP, 0, errand);
}

export class Errands {
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #rests: Rests;
  /** What the server is being told at this moment. */
  readonly #onTheirWay = new Set<string>();
  constructor(kept: Kept, post: Post, rests: Rests) {
    this.#kept = kept;
    this.#post = post;
    this.#rests = rests;
  }

  /** The server knows this one. What was to be told under the same name goes, but not behind an older word. */
  isTold(move: Move, errand: Extract<Errand, { do: 'block' }>): void {
    const key = keyOf(errand);
    move.put('notes', key, GROUP, 0, this.#onTheirWay.has(key) ? errand : null);
  }

  /** The server has it, though it never said so. One that is on its way has its answer coming. */
  hasArrived(errand: Errand): Promise<void> {
    return this.#kept.move(async (move) => {
      const key = keyOf(errand);
      const now = (await move.get('notes', key)) as Errand | null;
      if (this.#onTheirWay.has(key) || JSON.stringify(now) !== JSON.stringify(errand)) return;
      move.put('notes', key, GROUP, 0, null);
    });
  }

  /** One that fails does not hold up the others. The first failure is told at the end. */
  async run(isMeant: (errand: Errand) => boolean = () => true): Promise<void> {
    while (await this.#runOnce(isMeant));
  }
  /** True when something newer came under a name while the older one was told. */
  async #runOnce(isMeant: (errand: Errand) => boolean): Promise<boolean> {
    let hasNewer = false;
    const failures: unknown[] = [];
    for (const { key, value } of await this.#kept.list('notes', GROUP)) {
      const listed = value as Errand;
      if (!isMeant(listed)) continue;
      const about = 'chat' in listed ? listed.chat : listed.person;
      if (this.#rests.isResting('errand', about)) continue;
      // Until the server has named the conversation of a chat there is nobody to say yes to.
      if (listed.do === 'accept' && this.#conversationOf(listed) === null) continue;
      // Two words under one name are told one after the other: else the older one may arrive last.
      if (this.#onTheirWay.has(key)) continue;
      this.#onTheirWay.add(key);
      try {
        // While the others were told, it may have been taken back, or something newer may stand there.
        const errand = (await this.#kept.get('notes', key)) as Errand | null;
        if (errand === null) continue;
        try {
          if (this.#isOfTheSame(errand) && !this.#isOvertaken(errand)) await this.#do(errand);
          this.#rests.went('errand', about);
        } catch (error) {
          if (!(error instanceof PostError)) throw error;
          if (error.code !== 'refused' && !stopsAll(error)) {
            if (error.code === 'later') this.#rests.putOff('errand', about, error.afterSeconds);
            else this.#rests.failed('errand', about);
            continue;
          }
          // What the server refuses it refuses the next time as well.
          if (error.code !== 'refused') {
            failures.push(error);
            continue;
          }
        }
        await this.#kept.move(async (move) => {
          const now = (await move.get('notes', key)) as Errand | null;
          this.#onTheirWay.delete(key);
          // Something newer may have come under the same name meanwhile: that is still to be told.
          if (JSON.stringify(now) === JSON.stringify(errand))
            move.put('notes', key, GROUP, 0, null);
          else hasNewer ||= now !== null;
        });
      } finally {
        this.#onTheirWay.delete(key);
      }
    }
    if (failures.length > 0) throw failures[0];
    return hasNewer;
  }

  /** Blocks the server has not heard of yet. */
  async blocks(): Promise<Extract<Errand, { do: 'block' }>[]> {
    const all = (await this.#kept.list('notes', GROUP)).map(({ value }) => value as Errand);
    return all.filter((errand) => errand.do === 'block');
  }

  /**
   * The server failed while a request was deleted, and more came in since: that stands on the screen as a
   * request. For the server a deletion declines the whole of it, so it hears of none until the person has
   * deleted that as well.
   */
  #isOvertaken(errand: Errand): boolean {
    if (errand.do !== 'cleared') return false;
    const now = this.#kept.chats.get(errand.chat);
    return now?.waitsForYes === true && (now.newestOther?.place ?? 0) > errand.place;
  }
  /** Whether the chat is still one with whom this was said of. */
  #isOfTheSame(errand: Errand): boolean {
    if (!('people' in errand) || errand.people === null) return true;
    const now = this.#kept.chats.get(this.#kept.chatOf(errand.chat));
    return now !== undefined && isPair(now.people, errand.people);
  }

  /** As it is known now. When the yes was noted the server may not have named it yet, or another one. */
  #conversationOf({ chat, conversation }: Extract<Errand, { do: 'accept' }>): Uuid | null {
    const now = this.#kept.chats.get(this.#kept.chatOf(chat));
    return now?.conversation ?? conversation ?? null;
  }

  #do(errand: Errand): Promise<void> {
    switch (errand.do) {
      case 'clear':
        return this.#post.remove(errand.chat, errand.message, errand.token);
      case 'report':
        return this.#post.report(errand.id, errand.person);
      case 'block':
        return this.#post.block(errand.person, errand.isBlocked);
      case 'read':
        return this.#post.read(errand.chat, errand.message);
      case 'cleared':
        return this.#post.clear(errand.chat, errand.place);
      case 'accept':
        // The application's own way, with errors of its own.
        return this.#post
          .accept(errand.chat, this.#conversationOf(errand))
          .catch((error: unknown) => {
            throw errorOf(error, 'accept');
          });
    }
  }
}
