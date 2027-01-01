import type { ProtectedContent, ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { Kept, Move } from './kept.ts';
import { CLIENT_PACE } from './pace.ts';
import { noteSaid, REMOVED, saidAgain } from './reading.ts';
import { UNPLACED, markOf } from './rows.ts';
import type { ChatRow, OutgoingRow, RemovedText, TextRow, WrittenFor } from './rows.ts';

// What goes once more because the other one may not have had it: texts of a chat the server has lost, and
// words that took a text back. And what stands again, as it was, when it does not go after all.

/** What the server says when the other one of two people asks, and this one has not accepted. */
export const NOT_ACCEPTED = 'request_not_accepted';
/** A request takes so many texts, and no more before the other one has answered. */
export const AWAITING_REPLY = 'awaiting_reply';
/** The texts whose author has taken them back, and the word of it still waits. */
export const takenBack = (waiting: readonly OutgoingRow[]): ReadonlySet<Uuid> =>
  new Set(waiting.flatMap(({ content }) => (content.t === 'remove' ? [content.message] : [])));
/** Nothing has happened to it yet. */
export const waitsNew = (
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

type Parts = {
  core: ProtectedCore;
  kept: Kept;
  now: () => UnixSeconds;
  newMessageId: () => Uuid;
  wantRound: () => void;
};
export class Again {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }
  /** The other one of two people. */
  otherOf({ people }: ChatRow): Uuid | null {
    return people.find((one) => one !== this.#parts.core.device.account) ?? null;
  }
  /**
   * One that was to go once more did not. It was sent before, and may not have been read. `isEnd`: it was
   * no end of the chat after all, so nothing is another thing than it was.
   */
  async letStand(move: Move, { message }: OutgoingRow, isEnd = true): Promise<void> {
    move.dropOutgoing(message);
    const text = await move.ownText(message);
    if (text === null) return;
    const isUnsure = isEnd ? 'end' : (text.stood?.isUnsure ?? null);
    await this.standsAgain(move, { ...text, letStandIn: text.chat }, isUnsure);
  }
  /** Where it stood before, or below all that this device has read there. */
  async standsAgain(move: Move, text: TextRow, isUnsure: TextRow['isUnsure']): Promise<void> {
    const { stood = null, chat } = text;
    const now = { ...text, state: 'sent' as const, isUnsure: isUnsure ?? null, stood: null };
    if (stood?.chat === chat) {
      const { place, contentHash, order } = stood;
      move.putText({ ...now, place, contentHash }, order);
      return;
    }
    // Among others of the same kind in the order they were written in.
    const from = (move.chat(chat)?.status?.place ?? 0) + 0.4;
    const others = await move.lines(chat, { after: from, before: from + 0.1 });
    let last = from;
    let next = from + 0.1;
    for (const { order, line } of others.sort((one, two) => one.order - two.order)) {
      if (line.type !== 'text' || line.message === text.message) continue;
      if (line.time > text.time) {
        next = order;
        break;
      }
      last = order;
    }
    move.putText(now, last + Math.min(0.0001, (next - last) / 2));
  }
  /** What was to go once more stays as it was: the server lets no other chat begin. */
  async standStill(move: Move, chat: Uuid): Promise<void> {
    for (const row of await move.waiting(chat)) {
      if (row.goesAgain !== undefined && row.sealed === null) await this.letStand(move, row, false);
    }
  }
  /**
   * Words that took texts back, of the last weeks: whoever had not fetched one still has the text, and
   * nobody may have written for days before the loss is noticed. Heard twice they say nothing new.
   */
  async #wordsAgain(
    move: Move,
    chat: Uuid,
    since: UnixSeconds | null = null,
  ): Promise<OutgoingRow[]> {
    const row = move.chat(chat);
    const other = row?.kind === 'dm' ? this.otherOf(row) : null;
    if (row === null || other === null || row.waitsForYes) return [];
    if (this.#parts.kept.blocked.has(other)) return [];
    const now = this.#parts.now();
    const { list } = await this.#parts.core.lists.contact(other, now);
    const waiting = await move.waiting(chat);
    // One that was refused goes no more by itself, and what it was refused for may be over with the chat.
    const onTheWay = takenBack(waiting.filter(({ state }) => state !== 'refused'));
    const removed: RemovedText[] = [];
    for (const one of await this.removed(move, row)) {
      const said = since === null ? null : await saidAgain(move, one.message);
      const { at = one.removedAt, missed = 0 } = said ?? {};
      if (since === null || (at >= since && missed < CLIENT_PACE.wordsAgainMost)) removed.push(one);
    }
    const words = removed.flatMap((one) => {
      const { message, removedAt, writtenFor, sealedFor, mark = null } = one;
      const isRecent = now - removedAt <= CLIENT_PACE.wordsAgainSeconds;
      if (!isRecent || onTheWay.has(message) || sealedFor !== (list?.identity ?? null)) return [];
      const word = { t: 'remove', message, mark } as const;
      return [{ ...waitsNew(chat, writtenFor, this.#parts.newMessageId(), word), time: now }];
    });
    const again = words.slice(-CLIENT_PACE.wordsAgainAtOnce);
    const said = takenBack(again);
    for (const { message, content, state } of waiting) {
      const isSaid = content.t === 'remove' && said.has(content.message);
      if (isSaid && state === 'refused') move.dropOutgoing(message);
    }
    for (const message of said) {
      const missed = ((await saidAgain(move, message))?.missed ?? 0) + (since === null ? 0 : 1);
      noteSaid(move, message, { at: now, missed });
    }
    return again;
  }
  /** What this person took back in a chat of two, the oldest first, also what was deleted here since. */
  async removed(move: Move, row: ChatRow): Promise<RemovedText[]> {
    const person = this.otherOf(row);
    if (person === null) return [];
    const deleted = (await this.#parts.kept.list('notes', REMOVED)).map(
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
  /**
   * After a new period: it begins behind whatever waits. `since`: the other one has missed something of
   * this person that was written after that time.
   */
  async sayAgain(move: Move, chat: Uuid, since: UnixSeconds | null = null): Promise<void> {
    const words = await this.#wordsAgain(move, chat, since);
    if (words.length === 0) return;
    const last = (await move.waiting(chat)).at(-1)?.number ?? 0;
    for (const [at, word] of words.entries()) move.putOutgoing({ ...word, number: last + 1 + at });
    move.changeChat(chat, { hasOutgoing: true });
    this.#parts.wantRound();
  }
  /**
   * The server has lost a chat, and with it texts the other one may never have had. Those of today go once
   * more by themselves, under the id they have: whoever had one drops the second. They go only to the
   * identity they were written for, and none with files, whose bytes may be gone as well. What its author
   * has taken back does not go, nor anything to somebody who is blocked. They stand before all that waits.
   */
  async goAgain(move: Move, chat: Uuid): Promise<boolean> {
    const old = move.chat(chat);
    const now = this.#parts.now();
    const { account } = this.#parts.core.device;
    const other = old?.people.find((one) => one !== account);
    // The end of a request without an answer may have been a no. Nothing goes after it.
    const lines = await move.lines(chat);
    // Here or in a chat before this one.
    const isAnswered = lines.some(
      ({ line }) => line.type === 'text' && line.from.account === other,
    );
    const hasAnswered = isAnswered || old?.answered !== undefined;
    const isKnown = !old?.waitsForYes && (old?.isAccepted === true || hasAnswered);
    if (other === undefined || !isKnown || this.#parts.kept.blocked.has(other)) return false;
    const { list } = await this.#parts.core.lists.contact(other, now);
    const back = takenBack(await move.waiting(chat));
    let isAny = false;
    for (const row of await move.waiting(chat)) {
      if (row.goesAgain === undefined || row.sealed !== null || !back.has(row.message)) continue;
      await this.letStand(move, row, false);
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
  async putTogether(move: Move, from: Uuid, to: Uuid, refusal: string | null): Promise<void> {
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
}
