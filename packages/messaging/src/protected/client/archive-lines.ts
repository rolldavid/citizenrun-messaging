import type {
  ArchiveLine,
  ContactView,
  HistoryLine,
  OwnChatNote,
  OwnContactNote,
  Uuid,
} from '../types.ts';
import { toBase64Url } from './bytes.ts';
import { isCount, isFields, isId, readContent, whole } from './content.ts';
import type { Kept } from './kept.ts';
import { namesOf } from './names.ts';
import { isOnScreen, markOf } from './rows.ts';
import type { ChatRow, TextRow } from './rows.ts';

// What a line of the sealed copy says, and how it is known again.

type Named = ArchiveLine | { a: 'text'; line: Pick<HistoryLine, 'from' | 'message'> };

const isOrNull = (is: (value: unknown) => boolean, value: unknown): boolean =>
  value === null || value === undefined || is(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isHash = (value: unknown): boolean => isString(value) && /^[0-9a-f]{96}$/.test(value);
const isYesOrNo = (value: unknown): boolean => typeof value === 'boolean';
const isAll = (is: (value: unknown) => boolean, value: unknown): boolean =>
  Array.isArray(value) && value.every(is);
function isContact(note: unknown): boolean {
  if (!isFields(note)) return false;
  const { account, identity, listNumber, listHash, firstSeen, comparedAt } = note;
  const isList = isHash(identity) && isHash(listHash) && isCount(listNumber) && listNumber > 0;
  const isSeen = isCount(firstSeen) && isOrNull(isCount, comparedAt);
  const names = [note['handle'], note['name'], note['picture']];
  return isId(account) && isList && isSeen && names.every((one) => isOrNull(isString, one));
}
function isChat(note: unknown): boolean {
  if (!isFields(note)) return false;
  const { chat, kind, person, people, period, isRequest, waitsForYes, readPlace } = note;
  const isOne = isId(chat) && (kind === 'dm' || kind === 'group') && isOrNull(isId, person);
  const isAnswered = isOrNull(isYesOrNo, isRequest) && isOrNull(isYesOrNo, waitsForYes);
  const isRead =
    isCount(period) && isOrNull(Number.isFinite, readPlace) && isOrNull(isCount, note['clearedAt']);
  return isOne && isAnswered && isRead && isAll(isId, people);
}
function isText(line: unknown): boolean {
  if (!isFields(line)) return false;
  const { chat, message, from, time, place, replyTo, replyMark, mark, content, files } = line;
  const isOne = isId(chat) && isId(message) && isId(from) && isCount(time);
  const isPlaced = isOrNull(Number.isFinite, place) && isOrNull(isId, replyTo);
  const isMarked = isOrNull(isString, replyMark) && isOrNull(isString, mark);
  if (!isOne || !isPlaced || !isMarked || !Array.isArray(files) || !files.every(isString))
    return false;
  return readContent(content, files.length) !== null;
}
/**
 * Whether this version knows what the line says. Any device of the list could write into the copy, one that was
 * taken off since as well, and a later version may write what this one has never heard of. The core does not look
 * into it. Such a line is passed over, and stays in its piece as it is when that is written again.
 */
export function isKnown(line: ArchiveLine): boolean {
  const { a, note, line: text } = line as { a: unknown; note?: unknown; line?: unknown };
  if (a === 'contact') return isContact(note);
  return a === 'chat' ? isChat(note) : a === 'text' && isText(text);
}
/** Its name in every device's copy. */
export function idOf(line: Named): string {
  if (line.a === 'contact') return `contact/${line.note.account}`;
  if (line.a === 'chat') return `chat/${line.note.chat}`;
  return `text/${line.line.from}/${line.line.message}`;
}
/** The same of whatever stands in a piece, and with it what may change there. */
export const inPiece = (line: ArchiveLine): readonly [id: string, sum: string] =>
  isKnown(line) ? [idOf(line), sumOf(line)] : [otherOf(JSON.stringify(line)), ''];
const numberOf = (text: string): string => {
  let sum = 0;
  for (const letter of text) sum = (Math.imul(sum, 31) + (letter.codePointAt(0) ?? 0)) | 0;
  return sum.toString(36);
};
const otherOf = (text: string): string => `other/${String(text.length)}/${numberOf(text)}`;
const PLACED = '/';
/**
 * Another one says that the line has changed. A text changes only in the mark others name it by, and once when
 * its place is known.
 */
export function sumOf(line: ArchiveLine): string {
  if (line.a === 'text') {
    const { mark, place } = line.line;
    return `${mark?.slice(0, 8) ?? ''}${place === undefined ? '' : PLACED}`;
  }
  // How far the person has read changes with every text, and goes with whatever else does.
  const note = line.a === 'chat' ? { ...line.note, readPlace: 0 } : line.note;
  return numberOf(JSON.stringify(note));
}

// Texts from the copy stand above all that is read in the chat itself: those with a place by their places, and
// above these, by their time, the ones without it and those of a chat that this one has followed. It is more than
// any place, also in a chat the server has put back, and small enough that a place still has room for fractions.
const COPIED = 30_000_000_000;
/** `at`: how far down it stood in its piece. */
export function orderOfCopied({ chat, time, place }: HistoryLine, into: Uuid, at: number): number {
  // One above that is none a server gives, and would let an old text stand below those of now.
  if (place !== undefined && place > 0 && place < COPIED && chat === into) return place - COPIED;
  return time - 2 * COPIED + Math.min(at, 9_999) / 10_000;
}
/** The place the server gave a text in its chat. Null for one from before a loss: the places began again since. */
function placeOf({ place, givenPlace, standsAt }: TextRow): number | null {
  const given = givenPlace ?? standsAt ?? place;
  return given !== null && given > 0 ? given : null;
}
/** A text as it is to stand in the copy. What another version of this library wrote beside it stays. */
export function renewed(there: ArchiveLine | undefined, here: ArchiveLine): ArchiveLine {
  if (there?.a !== 'text' || here.a !== 'text') return here;
  const { place, ...was } = there.line;
  // A place says something in its own chat alone.
  const known = place !== undefined && was.chat === here.line.chat ? { place } : {};
  return { ...there, ...here, line: { ...was, ...known, ...here.line } };
}

/** Only what is a text for good: it was read here, or the server has it. */
export const isInCopy = (row: TextRow): row is TextRow & { content: HistoryLine['content'] } =>
  (row.state === 'read' || row.state === 'sent') && row.content !== null && isOnScreen(row);
export function lineOf(row: TextRow & { content: HistoryLine['content'] }): HistoryLine {
  const { chat, message, from, time, replyTo, replyMark = null, content, files } = row;
  const place = placeOf(row);
  return {
    ...{ chat, message, from: from.account, time, replyTo, replyMark, mark: markOf(row) },
    content: whole(content),
    ...(place === null ? {} : { place }),
    files: files.map(toBase64Url),
  };
}

export function chatNoteOf(row: ChatRow, self: Uuid): OwnChatNote {
  const { chat, kind, people, status, outside, isRequest, waitsForYes, readPlace } = row;
  return {
    ...{ chat, kind, isRequest, waitsForYes, readPlace },
    people: [...people].sort(),
    person: kind === 'dm' ? (people.find((one) => one !== self) ?? null) : null,
    period: status?.period ?? outside?.period ?? 0,
    clearedAt: row.clearedAt ?? null,
    mutedUntil: null,
    pinnedAt: null,
  };
}
/** Null: this device knows no keys of that person yet. */
export async function contactNoteOf(
  kept: Kept,
  { account, list, firstSeen, compared }: ContactView,
): Promise<OwnContactNote | null> {
  if (list === null) return null;
  const names = await namesOf(kept, account);
  return {
    ...{ account, identity: list.identity, listNumber: list.number, listHash: list.hash },
    firstSeen: firstSeen ?? 0,
    comparedAt: compared?.stillTrue === true ? compared.at : null,
    handle: whole(names?.now.handle ?? null),
    name: whole(names?.now.name ?? null),
    picture: null,
  };
}

/** Whether the copy has this text already as it is here, or with a place that is not known here. */
export const isThere = (sum: string | undefined, line: ArchiveLine): boolean => {
  const here = sumOf(line);
  return sum === here || sum === `${here}${PLACED}`;
};
/** What two devices of a person know of the same one or the same chat: neither takes away what the other had. */
export function joined(there: ArchiveLine, here: ArchiveLine): ArchiveLine {
  if (there.a === 'contact' && here.a === 'contact') {
    const [was, now] = [there.note, here.note];
    if (was.identity !== now.identity) return here;
    const list = was.listNumber > now.listNumber ? was : now;
    return {
      a: 'contact',
      note: {
        ...was,
        ...now,
        listNumber: list.listNumber,
        listHash: list.listHash,
        firstSeen: Math.min(was.firstSeen, now.firstSeen),
        comparedAt: now.comparedAt ?? was.comparedAt,
        handle: now.handle ?? was.handle,
        name: now.name ?? was.name,
      },
    };
  }
  if (there.a === 'chat' && here.a === 'chat') {
    const [was, now] = [there.note, here.note];
    const newest = was.period > now.period ? { ...now, ...was } : { ...was, ...now };
    // A yes on one of them is a yes.
    const waitsForYes = was.waitsForYes && now.waitsForYes;
    const person = now.person ?? was.person;
    const clearedAt = Math.max(was.clearedAt ?? 0, now.clearedAt ?? 0) || null;
    return {
      a: 'chat',
      note: { ...newest, person, waitsForYes, clearedAt, readPlace: now.readPlace },
    };
  }
  return here;
}
