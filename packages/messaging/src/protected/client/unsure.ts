import type { Hash, Uuid } from '../types.ts';
import type { Move } from './kept.ts';
import type { TextRow } from './rows.ts';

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
  const answered = move.chat(chat)?.newestOther?.place ?? -Infinity;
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
 * The chat goes on in another one, or in a new period: what was not answered may have been left out. The
 * same holds for a request without an answer. It says nothing of a no, which nobody is told of.
 */
export async function unsureAfterEnd(move: Move, chat: Uuid): Promise<void> {
  const row = move.chat(chat);
  if (row?.kind !== 'dm') return;
  // Those of a chat before this one lie below its first place, and were judged when that one ended.
  const answered = row.newestOther?.place ?? 0;
  for (const { order, line } of await ownTexts(move, chat)) {
    const isSent = line.state === 'sent' && order > answered;
    if (isSent && line.isUnsure == null) move.putText({ ...line, isUnsure: 'end' }, order);
  }
}
