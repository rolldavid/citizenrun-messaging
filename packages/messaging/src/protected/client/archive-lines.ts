import type {
  ArchiveLine,
  ContactView,
  HistoryLine,
  OwnChatNote,
  OwnContactNote,
  Uuid,
} from '../types.ts';
import { toBase64Url } from './bytes.ts';
import type { Kept } from './kept.ts';
import { namesOf } from './names.ts';
import { isOnScreen, markOf } from './rows.ts';
import type { ChatRow, TextRow } from './rows.ts';

// What a line of the sealed copy says, and how it is known again.

type Named = ArchiveLine | { a: 'text'; line: Pick<HistoryLine, 'from' | 'message'> };
/** Its name in every device's copy. */
export function idOf(line: Named): string {
  if (line.a === 'contact') return `contact/${line.note.account}`;
  if (line.a === 'chat') return `chat/${line.note.chat}`;
  return `text/${line.line.from}/${line.line.message}`;
}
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
  let sum = 0;
  for (const letter of JSON.stringify(note)) {
    sum = (Math.imul(sum, 31) + (letter.codePointAt(0) ?? 0)) | 0;
  }
  return sum.toString(36);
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
    ...{ chat, message, from: from.account, time, replyTo, replyMark, mark: markOf(row), content },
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
    handle: names?.now.handle ?? null,
    name: names?.now.name ?? null,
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
