import type { Hash, Uuid } from '../types.ts';
import type { Move } from './kept.ts';
import { placeIn } from './rows.ts';
import type { ChatRow, TextRow } from './rows.ts';

// Which own texts may not have been read. "Sent" says that the server has a text, and that the person it
// was written to can open it. The second half ends when that person's keys turn out to be others, or when
// a chat begins anew before they have answered. Nothing is taken away: the text says so, and can go again.

async function ownTexts(move: Move, chat: Uuid): Promise<{ order: number; line: TextRow }[]> {
  const { account } = move.device;
  return (await move.lines(chat)).flatMap(({ order, line }) => {
    const isOwn = line.type === 'text' && line.from.account === account && line.content !== null;
    return isOwn ? [{ order, line }] : [];
  });
}

/**
 * The other one of two people has other keys now. Usually they began anew: whatever they had answered was
 * read. But when keys come back that were known before, those in between were never theirs, and neither
 * was any answer.
 */
export async function unsureAfterKeys(
  move: Move,
  chat: Uuid,
  { was, now }: { was: Hash | null; now: Hash | null },
): Promise<void> {
  const lines = await move.lines(chat);
  const left = lines.filter(({ line }) => line.type === 'new_keys' && line.was === now).at(-1);
  const answered = move.chat(chat)?.answered ?? -Infinity;
  for (const { order, line } of await ownTexts(move, chat)) {
    const { sealedFor, isUnsure } = line;
    if (sealedFor == null) continue;
    // One that was not answered stays as it is when the keys come back: that person was out of the chat
    // meanwhile, and may never have had it.
    if (sealedFor === now) continue;
    const isFor = left === undefined ? sealedFor === was && order > answered : order > left.order;
    if (isFor && isUnsure == null) move.putText({ ...line, isUnsure: 'keys' }, order);
  }
}

/**
 * The server has lost the chat with these texts in it, and they do not go once more by themselves. Those the
 * other one is said to have seen are left out.
 */
export async function unsureAfterLoss(move: Move, chat: Uuid): Promise<void> {
  const row = move.chat(chat);
  if (row?.kind !== 'dm') return;
  for (const { order, line } of await unanswered(move, row)) {
    if (line.removedAt === undefined) move.putText({ ...line, isUnsure: 'end' }, order);
  }
}
/**
 * A passkey brought the other one back at `place`, and another device of theirs may be lost with what it had not
 * read: the own texts from before it that nobody has answered. What the server says they have read counts only for
 * one from before: this device may hear of a later one first.
 */
export async function unreadBefore(
  move: Move,
  chat: Uuid,
  place: number,
): Promise<{ order: number; line: TextRow }[]> {
  const row = move.chat(chat);
  if (row?.kind !== 'dm') return [];
  const { otherRead } = row;
  const read = otherRead === null ? null : await move.ownText(otherRead);
  const isFromBefore = read?.chat === chat && read.place !== null && read.place < place;
  const all = await unanswered(move, isFromBefore ? row : { ...row, otherRead: null });
  const waits = (await ownTexts(move, chat)).filter(({ line }) => line.goesTo !== undefined);
  const isWaiting = new Set(waits.map(({ line }) => line.message));
  return [
    ...waits,
    ...all.filter((one) => placeIn(one) < place && !isWaiting.has(one.line.message)),
  ].filter(({ line }) => line.removedAt === undefined && line.sentAgainAs === undefined);
}
/** Own texts the server took, and of which the other one has not said that they had read them. */
export async function unanswered(
  move: Move,
  { chat, answered = 0, otherRead }: ChatRow,
): Promise<{ order: number; line: TextRow }[]> {
  return (await ownTexts(move, chat)).filter(
    (one) =>
      one.line.state === 'sent' &&
      one.line.isUnsure == null &&
      placeIn(one) > answered &&
      one.line.message > (otherRead ?? ''),
  );
}

/**
 * The chat goes on in another one, or in a new period: what was not answered may have been left out. The
 * same holds for a request without an answer. It says nothing of a no, which nobody is told of.
 */
export async function unsureAfterEnd(move: Move, chat: Uuid): Promise<void> {
  const row = move.chat(chat);
  if (row?.kind !== 'dm') return;
  // Those of a chat before this one lie below its first place, and were judged when that one ended.
  const { answered = 0 } = row;
  for (const { order, line } of await ownTexts(move, chat)) {
    const isSent = line.state === 'sent' && placeIn({ order, line }) > answered;
    // What goes once more by itself is not in doubt before that has failed.
    if (isSent && line.goesTo === undefined && line.isUnsure == null)
      move.putText({ ...line, isUnsure: 'end' }, order);
  }
}
