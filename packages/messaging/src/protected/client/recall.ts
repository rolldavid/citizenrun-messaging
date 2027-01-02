import type { HistoryLine, OwnChatNote, UnixSeconds, Uuid } from '../types.ts';
import { orderOfCopied } from './archive-lines.ts';
import { fromBase64Url } from './bytes.ts';
import { isSameText } from './content.ts';
import type { Move } from './kept.ts';
import {
  AGAIN,
  DELETED,
  NO_DEVICE,
  OF_THE_COPY,
  TAKEN_BACK,
  keyOfDeleted,
  isOnScreen,
  isPair,
  hasMark,
  keyOfAgain,
  newChat,
  writtenForIn,
} from './rows.ts';
import type { ChatRow, TextRow } from './rows.ts';

// What a device that came back takes over from the sealed copy: the chats first, so that nobody who writes is
// a stranger, and then the texts, the newest first.

/** Null: there is nobody in it who could be named. */
function chatFrom(note: OwnChatNote): ChatRow | null {
  const { chat, kind, people, person, period, isRequest, waitsForYes, readPlace } = note;
  if (kind === 'own' || (kind === 'dm' && person === null)) return null;
  return {
    ...newChat(chat, kind),
    ...{ people, isRequest, waitsForYes, readPlace },
    isAccepted: !waitsForYes,
    isOfCopy: true,
    ...(note.clearedAt == null ? {} : { clearedAt: note.clearedAt, clearedThen: note.clearedAt }),
    outside: { period, place: 0 },
  };
}
/**
 * The chats as the copy names them. The server had the later one of two with one person last, and the id of the
 * other one leads there. One that is here already stays as it is.
 */
export function recallChats(move: Move, notes: readonly OwnChatNote[]): void {
  const withPerson = new Map<Uuid, Uuid>();
  for (const { kind, person, chat } of notes) {
    if (kind === 'dm' && person !== null) withPerson.set(person, chat);
  }
  for (const note of notes) {
    const there = move.chat(note.chat);
    if (there !== null) {
      const isSame =
        note.person !== null && isPair(there.people, [move.device.account, note.person]);
      if (there.kind === 'dm' && note.kind === 'dm' && isSame)
        move.changeChat(note.chat, { isOfCopy: true });
      continue;
    }
    const row = chatFrom(note);
    if (row === null) continue;
    const later = note.person === null ? undefined : withPerson.get(note.person);
    if (note.kind !== 'dm' || later === undefined || later === note.chat) move.putChat(row);
  }
  for (const { chat, kind, person } of notes) {
    const later = kind === 'dm' && person !== null ? withPerson.get(person) : undefined;
    const isLed = later !== undefined && later !== chat && move.chat(chat) === null;
    if (isLed && move.leadOf(chat) === null && move.chat(later) !== null)
      move.leaveFor(chat, later);
  }
}

/** One text of the copy, into the chat it stands in now. `at`: how far down it was in its piece. */
export async function recallText(
  move: Move,
  chat: Uuid,
  line: HistoryLine,
  at: number,
): Promise<'taken' | 'here' | 'deleted' | 'unknown'> {
  const row = move.chat(chat);
  const { account } = move.device;
  if (row === null || row.kind === 'own') return 'unknown';
  if (!row.people.includes(line.from)) return 'unknown';
  // The conversation was deleted since this device came back, here or up to a place on another one.
  const isAbove = line.chat === chat && line.place !== undefined && line.place > row.cleared;
  if (row.isCopyCleared === true || (row.cleared > 0 && !isAbove)) {
    await staysDeleted(move, row, line);
    return 'deleted';
  }
  // Its author has taken it back, and the device that put it into the copy has not heard of that.
  if ((await move.get('notes', keyOfDeleted(line.from, line.message))) === TAKEN_BACK)
    return 'deleted';
  const known = await move.textOf(chat, line.from, line.message);
  if (known.row !== null) return 'here';
  // Its author has sent it once more, and that one was faster than the copy.
  const second = (await move.get('notes', keyOfAgain(line.from, line.message))) as Uuid | null;
  if (second !== null) {
    const { row: later } = await move.textOf(chat, line.from, second);
    if (later !== null && isOnScreen(later) && isSameText(later.content, line.content)) {
      const isOfItself = later.content?.t === 'text' && later.content.writtenAt !== undefined;
      if (line.from === account || !isOfItself || (later.place ?? 0) <= 0) return 'here';
      await givesWay(move, chat, later);
    }
  }
  const isOwn = line.from === account;
  if (await isRepeat(move, row, line, isOwn)) return 'here';
  const { message, time, replyTo, replyMark = null, mark = null, content } = line;
  const order = orderOfCopied(line, chat, at);
  const text: TextRow = {
    type: 'text',
    ...{ key: known.key, chat, message, time, replyTo, replyMark, content },
    from: { account: line.from, device: NO_DEVICE },
    place: order,
    ...(line.place !== undefined && line.chat === chat ? { givenPlace: line.place } : {}),
    files: line.files.flatMap((file) => fromBase64Url(file) ?? []),
    state: isOwn ? 'sent' : 'read',
    contentHash: null,
    ...(mark === null ? {} : { marks: [mark] }),
    removeToken: null,
    writtenFor: isOwn ? writtenForIn(row, account) : null,
  };
  move.putText(text, order);
  const newest = move.chat(chat)?.last ?? null;
  if (newest === null || newest.place < order) {
    const last = { message, from: line.from, time, place: order, content };
    move.changeChat(chat, { last });
  }
  return 'taken';
}
/**
 * One its author had sent before, under another id. The copy may have both, for another device may show the other one
 * of the two. Here one is shown, as in the chat itself: of the other one the first, and of the own ones the second.
 */
async function isRepeat(
  move: Move,
  { chat, kind }: ChatRow,
  { from, message, content, time }: HistoryLine,
  isOwn: boolean,
): Promise<boolean> {
  let isShown = false;
  for (const { message: first, mark } of content.t === 'text' ? (content.again ?? []) : []) {
    const { row: known } = await move.textOf(chat, from, first);
    if (known === null) move.put('notes', keyOfAgain(from, first), AGAIN, time, message);
    else if (
      isOnScreen(known) &&
      hasMark(known, mark, kind) &&
      isSameText(known.content, content)
    ) {
      if (isOwn) move.putText({ ...known, sentAgainAs: message }, known.place ?? 0);
      else isShown = true;
    }
  }
  return isShown;
}
/**
 * One that went once more by itself came before the copy did. This person had the first one: it is not unread, and
 * stands where it stood, above what was written after it.
 */
async function givesWay(move: Move, chat: Uuid, later: TextRow): Promise<void> {
  const { unread = 0, readPlace = 0, isCleared = false } = move.chat(chat) ?? {};
  await move.takeAway(chat, later);
  move.putText({ ...later, isRepeat: true }, later.standsAt ?? later.place ?? 0);
  const isUnread = unread > 0 && (later.place ?? 0) > readPlace;
  move.changeChat(chat, { isCleared, ...(isUnread ? { unread: unread - 1 } : {}) });
}
/** It was deleted before it came out of the copy. It is known by its name from here on, and so is one sent again. */
async function staysDeleted(move: Move, row: ChatRow, line: HistoryLine): Promise<void> {
  if (line.from === move.device.account) return;
  const { chat } = row;
  move.put('notes', keyOfDeleted(line.from, line.message), DELETED, line.time, OF_THE_COPY);
  const second = (await move.get('notes', keyOfAgain(line.from, line.message))) as Uuid | null;
  if (second === null) return;
  const { row: shown } = await move.textOf(chat, line.from, second);
  // One of that time alone: what its author has sent once more by hand is a text of now.
  if (shown?.standsAt === undefined && shown?.time !== line.time) return;
  const isUnread = row.unread > 0 && (shown.place ?? 0) > row.readPlace;
  await move.takeAway(chat, shown);
  if (isUnread) move.changeChat(chat, { unread: row.unread - 1 });
}
/** Whether a text can no longer come to this device in any other way. */
export const isFromBefore = (line: HistoryLine, cameAt: UnixSeconds): boolean =>
  line.time <= cameAt;
