import type { ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { Again } from './again.ts';
import type { Kept, Move } from './kept.ts';
import type { Lists } from './lists.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError } from './post.ts';
import type { Reader } from './reading.ts';
import { isAsked } from './rows.ts';
import type { ChatRow } from './rows.ts';
import { unanswered } from './unsure.ts';

// Somebody came back with a passkey: the chat takes their new device in although nobody writes, and what was
// written to the lost one goes once more by itself. What goes, and to whom, is in `again.ts`.

type Parts = {
  core: ProtectedCore;
  kept: Kept;
  now: () => UnixSeconds;
  again: Again;
  lists: Lists;
  reader: Reader;
  /** When it fails for one chat, that chat alone rests, and the round goes on. */
  byItself: (chat: Uuid, work: () => Promise<void>) => Promise<void>;
  /** A round of the engine, so many seconds from now. */
  roundIn: (seconds: number) => void;
};
export class Returns {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }
  /**
   * The list of the other one is another than the chat goes by, and a passkey may have brought a device back. The
   * chat follows their list although nobody writes: that device cannot write before it is in the chat, and what
   * went to the one in whose place it came may not have been read. For a text without an answer nobody looks first
   * who it was. Their list is looked at once for each of its versions.
   */
  async follow(): Promise<void> {
    const rows = [...this.#parts.kept.chats.values()].filter(
      (row) =>
        row.kind === 'dm' &&
        row.status?.state === 'active' &&
        row.newestLists > row.lists &&
        row.trouble === null &&
        row.pending === null &&
        row.takenAt === null &&
        !row.wantsChange &&
        !row.isOver &&
        !row.waitsForYes &&
        !isAsked(row),
    );
    for (const row of rows) {
      await this.#parts.kept.still(row, async (move, now) => {
        const from = this.#parts.now() - CLIENT_PACE.wordsAgainSeconds;
        const all = await unanswered(move, now);
        if (all.some(({ line }) => line.time >= from)) {
          move.changeChat(row.chat, { wantsChange: true });
        }
      });
      if (await this.#isToLook(row.chat)) {
        await this.#parts.byItself(row.chat, () => this.#followOne(row));
      }
    }
  }
  async #isToLook(chat: Uuid): Promise<boolean> {
    const row = this.#parts.kept.chats.get(chat);
    if (row === undefined || row.wantsChange || row.newestLists <= (row.lookedLists ?? 0))
      return false;
    // A text that is to go asks for their list itself, with pauses of its own, and brings the chat to it.
    const waiting = await this.#parts.kept.outgoing(chat);
    return waiting.every(({ state }) => state === 'ask_again' || state === 'refused');
  }
  async #followOne(row: ChatRow): Promise<void> {
    const { chat, newestLists } = row;
    const other = this.#parts.again.otherOf(row);
    if (other === null) return;
    const learned = await this.#parts.lists.meet(other).catch((error: unknown) => {
      // Whatever else the round asks for has an answer of its own. Nobody waits because this one is lost.
      const isLost = error instanceof PostError && error.code === 'no_answer';
      throw isLost ? new PostError('later', null, null, error.route) : error;
    });
    if (learned !== 'known') return;
    const back = await this.#parts.reader.broughtBack(other);
    await this.#parts.kept.still(row, async (move) => {
      await this.#parts.kept.open(chat);
      const { devices } = await this.#parts.core.chats.status(chat, this.#parts.now());
      const isOut = back.some((device) => !devices.some((one) => one.device === device));
      move.changeChat(chat, { lookedLists: newestLists, ...(isOut ? { wantsChange: true } : {}) });
    });
  }
  /** The next few texts for somebody who came back, when it is time for them. */
  async goesOn(chat: Uuid): Promise<boolean> {
    const row = this.#parts.kept.chats.get(chat);
    if (row?.goesOnAt == null || row.status?.state !== 'active' || row.trouble !== null)
      return false;
    const isAny = await this.#parts.kept.move((move) => this.#parts.again.goOn(move, chat));
    const next = this.#parts.kept.chats.get(chat)?.goesOnAt ?? null;
    if (next !== null) this.#parts.roundIn(Math.max(1, next - this.#parts.now()));
    return isAny;
  }
  /** What was deleted in the one before stays deleted, also where its author sends it once more. */
  staysDeleted(move: Move, from: Uuid, to: Uuid): void {
    const [was, now] = [move.chat(from), move.chat(to)];
    const clearedAt = Math.max(was?.clearedAt ?? 0, now?.clearedAt ?? 0);
    if (clearedAt > 0) move.changeChat(to, { clearedAt });
    const clearedThen = Math.max(was?.clearedThen ?? 0, now?.clearedThen ?? 0);
    if (clearedThen > 0) move.changeChat(to, { clearedThen });
    if (was?.isCopyCleared === true) move.changeChat(to, { isCopyCleared: true });
  }
}
