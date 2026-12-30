import type { Uuid } from '../types.ts';
import type { Kept, Move } from './kept.ts';
import { PostError } from './post.ts';
import type { Post } from './post.ts';

/** What the server still has to be told beside texts and changes. It is stored, and tried again quietly. */
export type Errand =
  /** The bytes of an own text that was taken away. */
  | { do: 'clear'; chat: Uuid; message: Uuid; token: Uint8Array }
  | { do: 'report'; id: Uuid; person: Uuid }
  | { do: 'block'; person: Uuid; isBlocked: boolean };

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
  }
};
export function putErrand(move: Move, errand: Errand): void {
  move.put('notes', keyOf(errand), GROUP, 0, errand);
}

export class Errands {
  readonly #kept: Kept;
  readonly #post: Post;
  constructor(kept: Kept, post: Post) {
    this.#kept = kept;
    this.#post = post;
  }

  /** One that fails does not hold up the others. The first failure is told at the end. */
  async run(): Promise<void> {
    const failures: unknown[] = [];
    for (const { value } of await this.#kept.list('notes', GROUP)) {
      const errand = value as Errand;
      try {
        await this.#do(errand);
      } catch (error) {
        if (!(error instanceof PostError)) throw error;
        // What the server refuses it refuses the next time as well.
        if (error.code !== 'refused') {
          failures.push(error);
          continue;
        }
      }
      await this.#kept.move(async (move) => {
        const now = (await move.get('notes', keyOf(errand))) as Errand | null;
        const isOther =
          now?.do === 'block' && errand.do === 'block' && now.isBlocked !== errand.isBlocked;
        if (!isOther) move.put('notes', keyOf(errand), GROUP, 0, null);
      });
    }
    if (failures.length > 0) throw failures[0];
  }

  /** Blocks the server has not heard of yet. */
  async blocks(): Promise<Extract<Errand, { do: 'block' }>[]> {
    const all = (await this.#kept.list('notes', GROUP)).map(({ value }) => value as Errand);
    return all.filter((errand) => errand.do === 'block');
  }

  #do(errand: Errand): Promise<void> {
    switch (errand.do) {
      case 'clear':
        return this.#post.remove(errand.chat, errand.message, errand.token);
      case 'report':
        return this.#post.report(errand.id, errand.person);
      case 'block':
        return this.#post.block(errand.person, errand.isBlocked);
    }
  }
}
