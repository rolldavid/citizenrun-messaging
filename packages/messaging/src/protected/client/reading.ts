import { ProtectedError } from '../types.ts';
import type {
  DeviceRef,
  ChatBrief,
  Hash,
  Opened,
  OpenedChange,
  OpenedText,
  ProtectedContent,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { isSameText, isShown, readContent } from './content.ts';
import { stepAfter } from './errors.ts';
import type { Step } from './errors.ts';
import { putErrand } from './errands.ts';
import { rolesAfter } from './group-views.ts';
import type { Kept, Move } from './kept.ts';
import { CLIENT_PACE } from './pace.ts';
import type { Arrived } from './post.ts';
import {
  DELETED,
  OF_THE_COPY,
  isShutGroup,
  keyOfDeleted,
  AGAIN,
  BELOW,
  NO_DEVICE,
  UNPLACED,
  restsForAnswer,
  staysHere,
  CHANGE_IS_IN,
  TAKEN_BACK,
  hasMark,
  isAsked,
  isOnScreen,
  keyOfAgain,
  keyOfMissing,
  keyOfNote,
  markOf,
  withMark,
  writtenForIn,
} from './rows.ts';
import type { ChatRow, Line, NoteRow, RemovedText, TextRow } from './rows.ts';
import { unsureAfterEnd } from './unsure.ts';

// What came is opened in the order of its places, and stored with the state of the keys in one
// transaction. A place is passed once and for all: either its text is stored, or a line says what is
// missing there.

/** Own texts that were deleted before it was known whether they had arrived. */
const DROPPED = 'dropped';
const TOLD = 'told';
const keyOfTold = (chat: Uuid, message: Uuid): string => `told/${chat}/${message}`;
const keyOfDropped = (message: Uuid): string => `dropped/${message}`;
/** A text this person has deleted with its chat. Its author's device may send it once more. */
/** Where a text without a place stands. */
async function orderOf(move: Move, { chat, key }: TextRow): Promise<number> {
  return (await move.lines(chat)).find((one) => one.key === key)?.order ?? 0;
}
/** Whether this is the text that is named so. */
const isNamed = (text: TextRow, message: Uuid, mark: Hash | null): boolean =>
  text.message === message && hasMark(text, mark, 'dm');
/** Taken over from the sealed copy, and not read in the chat. */
const isFromCopy = ({ contentHash, from, place }: TextRow): boolean =>
  contentHash === null && from.device === NO_DEVICE && place !== null;
export const REMOVED = 'removed';
/** When a word that takes a text back was said again, and how often because the other one missed something. */
export type Said = { at: UnixSeconds; missed: number };
const SAID = 'said';
const keyOfSaid = (message: Uuid): string => `${SAID}/${message}`;
export const saidAgain = async (move: Move, message: Uuid): Promise<Said | null> =>
  (await move.get('notes', keyOfSaid(message))) as Said | null;
export const noteSaid = (move: Move, message: Uuid, said: Said): void => {
  move.put('notes', keyOfSaid(message), SAID, said.at, said);
};
const keyOfRemoved = (message: Uuid): string => `${REMOVED}/${message}`;

/** Why reading stands still before a place. */
export type Halt =
  | { step: Exclude<Step, 'pass'>; place: number }
  /** Somebody began a new period there: this device needs its invitation. */
  | { step: 'join'; place: number; period: number };

/** What the own devices tell each other. The engine reads it. */
export type OwnNote = (move: Move, text: OpenedText) => Promise<void>;
/** Who came into a group, changed or left. */
export type RolesMoved = (
  move: Move,
  chat: Uuid,
  roster: OpenedChange['roster'],
  by: Uuid | null,
) => Promise<void>;
/** The other one of two people has missed something this person wrote in this chat after that time. */
export type HasMissed = (move: Move, chat: Uuid, since: UnixSeconds) => Promise<void>;
/** A passkey has brought a device of the other one into the chat, at that place. */
export type HasReturned = (move: Move, chat: Uuid, place: number, device: Uuid) => Promise<void>;

type Standing = Pick<TextRow, 'standsAt' | 'givenPlace'>;
/** A little below a line, here and in the copy, where that line has a place of its own there. */
function standingAfter(order: number, line: Line, room = BELOW): Standing {
  const little = Math.min(BELOW, room);
  const given = line.type === 'text' ? line.givenPlace : undefined;
  const standsAt = order + little;
  return given === undefined ? { standsAt } : { standsAt, givenPlace: given + little };
}

export class Reader {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #now: () => UnixSeconds;
  readonly #ownNote: OwnNote;
  readonly #hasMissed: HasMissed;
  readonly #rolesMoved: RolesMoved;
  readonly #hasReturned: HasReturned;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    now: () => UnixSeconds;
    ownNote: OwnNote;
    hasMissed: HasMissed;
    rolesMoved: RolesMoved;
    hasReturned: HasReturned;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#now = input.now;
    this.#ownNote = input.ownNote;
    this.#hasMissed = input.hasMissed;
    this.#rolesMoved = input.rolesMoved;
    this.#hasReturned = input.hasReturned;
  }

  /** Opens what came of one chat, as far as it goes. Null when all of it was read. */
  async read(chat: Uuid, arrived: readonly Arrived[]): Promise<Halt | null> {
    for (let at = 0; at < arrived.length; at += CLIENT_PACE.openedAtOnce) {
      const part = arrived.slice(at, at + CLIENT_PACE.openedAtOnce);
      const halt = await this.#kept.move(async (move) => {
        await this.#kept.open(chat);
        for (const item of part) {
          const halted = await this.place(move, chat, item);
          if (halted !== null) return halted;
        }
        return null;
      });
      if (halt !== null) return halt;
    }
    return null;
  }

  /** One place, within a move. */
  async place(move: Move, chat: Uuid, item: Arrived): Promise<Halt | null> {
    const halt = await this.#onePlace(move, chat, item);
    await this.clearDue(move, chat);
    return halt;
  }
  async #onePlace(move: Move, chat: Uuid, item: Arrived): Promise<Halt | null> {
    const row = move.chat(chat);
    if (row?.status == null || item.place <= row.status.place) return null;
    const { place, at } = item;
    await this.#compareTold(move, chat, item);
    if (item.type === 'ended') {
      await this.#skip(move, row, place, item.lostChange);
      this.#note(move, {
        type: 'missing',
        chat,
        place,
        at,
        texts: null,
        since: row.last?.time ?? null,
        message: null,
      });
      return null;
    }
    if (place > row.status.place + 1) {
      // The server leaves something out and says nothing of it. The next text that fits is read, and if a
      // change was among them, the chat begins anew.
      await this.#skip(move, row, place - 1, false);
      this.#note(move, {
        type: 'missing',
        chat,
        place: place - 1,
        at,
        texts: null,
        since: row.last?.time ?? null,
        message: null,
      });
    }
    if (item.type === 'gone') {
      await this.#skip(move, row, place, item.kind === 'change');
      if (await this.#gone(move, chat, item)) {
        // Nobody else has written it: what others left out is not explained by it.
        const { passed, heardSince } = row;
        move.changeChat(chat, { passed, heardSince });
      }
      return null;
    }
    if (item.period > row.status.period) {
      // After a restore of the server numbers are passed over, and this device never heard of the end of
      // its period. The core takes a later one only for a device that has lost its place.
      const isNext = item.period === row.status.period + 1;
      if (!isNext && row.status.state !== 'out') {
        await this.#skip(move, row, row.status.place, true);
      }
      return { step: 'join', place, period: item.period };
    }
    const isBefore = item.period < row.status.period;
    if (item.type === 'start' || isBefore || row.status.state === 'broken') {
      await this.#skip(move, row, place, false);
      if (item.type === 'envelope' && item.kind === 'text') {
        this.#note(move, { type: 'unreadable', chat, place, at });
      } else if (item.type === 'start' || isBefore) {
        // An honest server hands out nothing of this kind here. A text may have stood there.
        const since = row.last?.time ?? null;
        this.#note(move, { type: 'missing', chat, place, at, texts: 1, since, message: null });
      }
      return null;
    }
    let opened: Opened;
    try {
      const { kind, period, message, bytes } = item;
      opened = await this.#core.chats.open(
        { chat, period, place, kind, message, bytes },
        this.#now(),
      );
    } catch (error) {
      if (!(error instanceof ProtectedError)) throw error;
      const step = stepAfter(error.code);
      if (step !== 'pass') return { step, place };
      await this.pass(move, chat, item);
      return null;
    }
    // Of a newer version. Once it is passed, no later version of the application can read it either. In a
    // group one member could stop the reading of all by it.
    const isNewer = opened.item.type === 'unreadable' && opened.item.error === 'too_new';
    if (isNewer && row.kind !== 'group') {
      await this.#kept.letGo(chat);
      return { step: 'update', place };
    }
    move.took(opened);
    move.changeChat(chat, { status: opened.status });
    const isAgain = opened.item.type === 'unreadable' && opened.item.error === 'repeated';
    if (
      isAgain &&
      item.message !== null &&
      (await this.#standsHere(move, chat, item.message, item))
    )
      return null;
    await this.#take(move, chat, item.at, opened);
    if (opened.item.type === 'unreadable' && opened.item.error === 'wrong_epoch') {
      // A text of a later epoch: a change stood before it, and this device was not given that.
      const isBehind = item.kind === 'text' && item.epoch > row.status.epoch;
      const now = move.chat(chat);
      if (isBehind && now !== null) await this.#skip(move, now, place, true);
    }
    return null;
  }

  /**
   * An own text stands where the server said when it took it. When the queue has something else there,
   * nobody can say where the text is, or whether it was read.
   */
  async #compareTold(move: Move, chat: Uuid, item: Arrived): Promise<void> {
    const { place } = item;
    for (const { order, line } of await move.lines(chat, {
      after: place - 0.1,
      before: place + 0.1,
    })) {
      if (line.type !== 'text' || line.place !== place || line.contentHash !== null) continue;
      if (line.from.device !== this.#core.device.device) continue;
      const isIt =
        (item.type === 'envelope' || item.type === 'gone') && item.message === line.message;
      if (!isIt) move.putText({ ...line, isUnsure: 'place' }, order);
    }
  }

  /**
   * An own text was read already, in the place the server had told for it, and the queue has it in another
   * one. It stands where the queue has it, and what stood in the place that was told has not been seen.
   */
  async #standsHere(
    move: Move,
    chat: Uuid,
    message: Uuid,
    { place, at }: Pick<Arrived, 'place' | 'at'>,
  ): Promise<boolean> {
    const text = await move.ownText(message);
    const word = text === null ? await move.get('notes', keyOfTold(chat, message)) : null;
    const told = text?.place ?? (typeof word === 'number' ? word : 0);
    const isOwn = text?.chat === chat && text.from.device === this.#core.device.device;
    if ((text !== null && !isOwn) || told <= 0 || told >= place) return false;
    if (text === null) this.told(move, chat, message, place);
    else this.placed(move, text, place);
    this.#note(move, {
      type: 'missing',
      chat,
      place: told,
      at,
      texts: 1,
      since: text?.time ?? null,
      message: null,
    });
    return true;
  }

  /** Where the server said that a word stands which has no line of its own, as one that takes a text back. */
  told(move: Move, chat: Uuid, message: Uuid, place: number): void {
    move.put('notes', keyOfTold(chat, message), TOLD, this.#now(), place);
  }

  /** A place this device cannot read, whatever it does. A change there ends the period. */
  async pass(move: Move, chat: Uuid, item: Arrived): Promise<void> {
    const row = move.chat(chat);
    if (row?.status == null) return;
    const isChange = item.type === 'envelope' && item.kind === 'change';
    await this.#skip(move, row, item.place, isChange);
    this.#note(move, { type: 'unreadable', chat, place: item.place, at: item.at });
  }

  async #skip(move: Move, row: ChatRow, place: number, lostChange: boolean): Promise<void> {
    if (row.status === null) return;
    const passed = row.passed + place - row.status.place;
    // A chat that cannot be read any more is only counted on: the core begins it anew.
    if (row.status.state === 'broken') {
      move.changeChat(row.chat, { status: { ...row.status, place }, passed, heardSince: [] });
      return;
    }
    const { status } = move.took(
      await this.#core.chats.skip(row.chat, place, lostChange, this.#now()),
    );
    move.changeChat(row.chat, { status, passed, heardSince: [] });
  }

  /**
   * That a text was taken away is for its author to say, not for the server. Until that word comes a line
   * says that something is missing. True when it is a text of this device.
   */
  async #gone(
    move: Move,
    chat: Uuid,
    { place, at, message }: Extract<Arrived, { type: 'gone' }>,
  ): Promise<boolean> {
    const since = move.chat(chat)?.last?.time ?? null;
    const lines = await move.lines(chat, { after: place - 0.1, before: place + 0.1 });
    // An own text whose place the server's answer has told already.
    const isOwn = ({ line }: { line: Line }): boolean =>
      line.type === 'text' && line.place === place && line.message === message;
    if (lines.some(isOwn)) return true;
    const own = message === null ? null : await move.ownText(message);
    if (own?.standsAt !== undefined && own.chat === chat && own.place === place) return true;
    let named = message;
    if (message !== null) {
      const dropped = await move.get('notes', keyOfDropped(message));
      const stands = `${chat}/${String(place)}`;
      // It explains one place, and that one as often as it comes.
      if (dropped === true || dropped === stands) {
        move.put('notes', keyOfDropped(message), DROPPED, this.#now(), stands);
        return true;
      }
      if (dropped !== null) named = null;
      // The word about one text explains one place. The server may name the same id for two.
      const isTaken =
        (await move.get('texts', message)) !== null ||
        (await move.get('texts', keyOfMissing(chat, message))) !== null;
      if (isTaken) named = null;
    }
    this.#note(move, { type: 'missing', chat, place, at, texts: 1, since, message: named });
    return false;
  }

  /**
   * Lines that warn: something is missing, cannot be read, or goes by other keys. Nothing a server can
   * cause ever takes one away. Only its author's own word explains a text that is missing, and only the
   * person's own "Delete conversation" removes the rest.
   */
  #note(move: Move, note: NoteRow): void {
    if (note.place <= (move.chat(note.chat)?.cleared ?? 0)) return;
    // What is missing stands above the text that tells of it. No two lines have the same order.
    const order = note.type === 'missing' ? note.place - 0.5 : note.place;
    move.put('texts', keyOfNote(note), note.chat, order, note);
  }

  async #take(move: Move, chat: Uuid, at: UnixSeconds, { item }: Opened): Promise<void> {
    const { place } = item;
    switch (item.type) {
      case 'text': {
        const row = move.chat(chat);
        // Places that were passed have their line already. It counts once for each device that wrote.
        const { device } = item.from;
        const passed = row?.passed ?? 0;
        const heard = row?.heardSince ?? [];
        const isFirst = !heard.includes(device);
        const missing = item.missingBefore - (isFirst ? passed : 0);
        const isOver = passed === 0 || heard.length >= CLIENT_PACE.sendersAfterGap;
        move.changeChat(chat, {
          wantsRenewal: true,
          ...(isOver ? { passed: 0, heardSince: [] } : {}),
          ...(!isOver && isFirst ? { heardSince: [...heard, device] } : {}),
          // Its author goes by a newer list than this device knows. It is asked for.
          ...(item.newerLists && row !== null
            ? { newestLists: Math.max(row.newestLists, row.lists + 1), wantsChange: true }
            : {}),
        });
        if (missing > 0) {
          this.#note(move, {
            type: 'missing',
            chat,
            place,
            at,
            texts: missing,
            since: row?.last?.time ?? null,
            message: null,
          });
        }
        this.#signed(move, chat, item.from);
        await this.#compareOrder(move, chat, item);
        await this.#hadRead(move, chat, item);
        if (item.from.account !== this.#core.device.account) await this.hasAnswered(move, chat);
        if (row?.kind === 'own') await this.#ownNote(move, item);
        else await this.#text(move, chat, at, item);
        return;
      }
      case 'change':
        this.#signed(move, chat, item.by);
        await this.#change(move, chat, at, item);
        await this.#cameBack(move, chat, item);
        return;
      case 'out':
        move.changeChat(chat, { pending: null, trouble: 'not_in' });
        this.#kept.isOpen(chat, false);
        return;
      case 'unreadable':
        this.#note(move, { type: 'unreadable', chat, place, at });
    }
  }

  /**
   * Before the yes to a group: whoever signed a text or a change that this device has opened in it belongs to it. What
   * came another way says nothing of that, nor does the group's own list: anybody can write names there.
   */
  #signed(move: Move, chat: Uuid, by: DeviceRef): void {
    const row = move.chat(chat);
    if (row === null || !isShutGroup(row)) return;
    const others = (row.signers ?? []).filter(({ account }) => account !== by.account);
    const { account, device } = by;
    move.changeChat(chat, { signers: [...others, { account, device }] });
  }

  /**
   * A device of the other one is in the chat from here on that none of their devices has let in: a passkey did.
   * Nobody can say whether another one of theirs ever had what was sent before, nor the words that took texts back.
   */
  async #cameBack(move: Move, chat: Uuid, { added, place }: OpenedChange): Promise<void> {
    const self = this.#core.device.account;
    if (move.chat(chat)?.kind !== 'dm') return;
    for (const { account, device } of added) {
      if (account === self) continue;
      const all = await this.broughtBack(account);
      if (all.includes(device)) await this.#hasReturned(move, chat, place, device);
    }
  }
  /** Devices on the signed list of somebody that none of the others there has let in, the newest last. */
  async broughtBack(account: Uuid): Promise<Uuid[]> {
    const { list } = await this.#core.lists.contact(account, this.#now());
    const devices = list?.devices ?? [];
    return devices
      .filter((one) => !devices.some(({ device }) => device === one.addedBy))
      .sort((one, two) => one.since - two.since)
      .map(({ device }) => device);
  }

  async #change(
    move: Move,
    chat: Uuid,
    at: UnixSeconds,
    { by, isOwn, place, roster }: OpenedChange,
  ): Promise<void> {
    const row = move.chat(chat);
    if (row === null) return;
    const members = roster.filter(({ role }) => role !== null && role !== 'invited');
    const came = members
      .map(({ account }) => account)
      .filter((account) => !row.people.includes(account));
    const left = roster
      .filter(({ role }) => role === null)
      .map(({ account }) => account)
      .filter((account) => row.people.includes(account));
    const people = [...row.people.filter((account) => !left.includes(account)), ...came];
    move.changeChat(chat, {
      people,
      ...(row.group === undefined ? {} : { group: rolesAfter(row.group, roster) }),
      ...(isOwn ? { ...CHANGE_IS_IN, wantsRenewal: false } : {}),
      // Somebody else may have let in whom this person is asked about.
      ...(row.asked != null || (row.declined ?? []).length > 0 ? { wantsChange: true } : {}),
    });
    if (row.kind === 'group' && roster.length > 0) {
      await this.#rolesMoved(move, chat, roster, by.account);
    }
    if (row.kind === 'group' && came.length + left.length > 0) {
      this.#note(move, { type: 'people', chat, place, at, by: by.account, came, left });
    }
  }

  async #text(move: Move, chat: Uuid, at: UnixSeconds, text: OpenedText): Promise<void> {
    const { message, from, place } = text;
    const content = readContent(text.content, text.files.length);
    if (content === null) {
      this.#note(move, { type: 'unreadable', chat, place, at });
      return;
    }
    if (content.t === 'remove') {
      await this.remove(move, chat, content.message, from.account, content.mark ?? null);
      return;
    }
    if (content.t === 'group_name') {
      move.changeChat(chat, { name: content.name });
      this.#note(move, { type: 'named', chat, place, at, by: from.account, name: content.name });
      return;
    }
    if (content.t === 'leave') {
      this.#note(move, { type: 'left', chat, place, at, by: from.account });
      // Said on another device of this person.
      if (from.account === this.#core.device.account) move.changeChat(chat, { isLeaving: true });
      return;
    }
    if (place <= (move.chat(chat)?.cleared ?? 0)) return;
    const { contentHash, mark } = text;
    const { key, row: here } = await move.textOf(chat, from.account, message);
    // The copy was faster than the chat: the same text stands where the chat has it.
    const isCopied = here !== null && isFromCopy(here) && isSameText(here.content, content);
    if (isCopied && !isOnScreen(here)) {
      move.putText({ ...here, contentHash, ...withMark(here, mark) }, here.place ?? place);
      return;
    }
    // One that was taken back here, and the word of it came first.
    if (here !== null && isFromCopy(here) && here.content === null) return;
    const known = isCopied ? null : here;
    if (known?.place === place) {
      // An own text whose place the server's answer has told already.
      move.putText({ ...known, contentHash, ...withMark(known, mark) }, place);
      return;
    }
    if (known !== null && known.place !== null) {
      // The first one counts. The same again says nothing new; another text under its id is not passed
      // over in silence, or two people could be shown different texts without a trace.
      if (known.contentHash !== contentHash) {
        this.#note(move, { type: 'unreadable', chat, place, at });
      } else if (mark !== null && known.marks?.includes(mark) !== true) {
        // It went once more in another chat, and may be named by either mark.
        move.putText({ ...known, ...withMark(known, mark) }, known.place);
      }
      return;
    }
    const self = this.#core.device;
    const isOwn = from.account === self.account;
    if (known === null && isOwn && (await move.get('notes', keyOfDropped(message))) !== null) {
      // Its chat was deleted here while the text was on its way. It may be read here more than once.
      return;
    }
    if (known === null) {
      // The same one, and no other text under its id.
      const deleted = await move.get('notes', keyOfDeleted(from.account, message));
      if ([contentHash, TAKEN_BACK, OF_THE_COPY].includes(deleted as never)) return;
    }
    const there = move.chat(chat);
    const then = known === null ? await this.#standsThen(move, chat, from.account, content) : null;
    if (then === 'deleted') return;
    const row: TextRow =
      known !== null
        ? { ...known, contentHash, ...withMark(known, mark) }
        : {
            type: 'text',
            key,
            chat,
            message,
            from,
            // Nobody writes from tomorrow to stand above all others.
            time: then?.time ?? Math.min(text.time, at),
            ...then?.standing,
            place,
            replyTo: text.replyTo,
            replyMark: text.replyMark,
            ...(mark === null ? {} : { marks: [mark] }),
            content,
            files: text.files,
            state: isOwn ? 'sent' : 'read',
            contentHash,
            removeToken: null,
            writtenFor: isOwn && there !== null ? writtenForIn(there, self.account) : null,
            ...(isOwn ? { sealedFor: await move.otherIn(chat, this.#now()) } : {}),
          };
    const before = move.chat(chat);
    if (await this.#isRepeat(move, row)) {
      move.putText({ ...row, isRepeat: true }, place);
      const { unread = 0, readPlace = 0 } = before ?? {};
      move.changeChat(chat, { newestOther: { message, place } });
      const isOfCopy = await this.#isOfCopy(move, chat, from.account, content);
      if (!isOfCopy && unread === 0 && readPlace > 0) {
        move.changeChat(chat, { readPlace: place });
        this.hasRead(move, chat, message);
      }
      return;
    }
    this.placed(move, row, place);
    const now = move.chat(chat);
    if (isOwn || now === null) return;
    if (now.kind === 'dm' && before?.last === null && before.newestOther === null) {
      // Later ones are held against the lists the chat goes by. For the first there is nothing before it.
      const { list } = await this.#core.lists.contact(from.account, this.#now());
      const isListed = list?.devices.some(({ device }) => device === from.device) !== false;
      const note = {
        type: 'former_device',
        chat,
        place: place + 0.2,
        at,
        by: from.account,
      } as const;
      if (!isListed) this.#note(move, note);
    }
    // Another device of this person may have shown it already. Ids are in the order of their times.
    const isRead = now.kind === 'dm' && now.read !== null && message <= now.read;
    move.changeChat(chat, {
      newestOther: { message, place },
      ...(isRead ? { readPlace: place, unread: 0 } : { unread: now.unread + 1 }),
    });
  }

  /**
   * Where a text stands that goes once more by itself. By the time it was written only on a device that came back
   * with a passkey itself, and only for times before that: else its author could put words between texts that were
   * read long ago. With the own ones it is where the one before stands. Null: where it came.
   */
  async #standsThen(
    move: Move,
    chat: Uuid,
    by: Uuid,
    content: ProtectedContent,
  ): Promise<{ time: UnixSeconds; standing?: Standing } | 'deleted' | null> {
    if (content.t !== 'text' || content.writtenAt === undefined) return null;
    const { writtenAt, again = [] } = content;
    for (const { message } of again) {
      // Whoever deleted the first one, or never saw it because it was taken back, sees none of the others.
      if ((await move.get('notes', keyOfDeleted(by, message))) !== null) return 'deleted';
      const isDropped = (await move.get('notes', keyOfDropped(message))) !== null;
      if (by === this.#core.device.account && isDropped) return 'deleted';
    }
    const lines = await move.lines(chat);
    if (by === this.#core.device.account) {
      const names = new Set(again.map(({ message }) => message));
      const first = lines.find(
        ({ line }) =>
          line.type === 'text' &&
          line.from.account === by &&
          names.has(line.message) &&
          isOnScreen(line) &&
          isSameText(line.content, content),
      );
      if (first?.line.type !== 'text') return null;
      return { time: first.line.time, standing: standingAfter(first.order, first.line) };
    }
    const now = this.#now();
    const devices = (await this.#core.lists.own(now))?.devices ?? [];
    const self = devices.find(({ device }) => device === this.#core.device.device);
    const isBack = self !== undefined && !devices.some(({ device }) => device === self.addedBy);
    if (!isBack || writtenAt > self.since) return null;
    if (now - writtenAt > CLIENT_PACE.wordsAgainSeconds + CLIENT_PACE.newIdAfterSeconds)
      return null;
    // Deleted on a device of before. What was deleted here is known by its name, and nothing else is gone with it:
    // this one may never have been on a screen.
    if (writtenAt <= (move.chat(chat)?.clearedThen ?? 0)) return 'deleted';
    const next = lines.findIndex(({ line }) => line.type === 'text' && line.time > writtenAt);
    if (next < 0) return { time: writtenAt };
    const above = lines[next - 1];
    const below = lines[next]?.order ?? 0;
    const standing =
      above === undefined
        ? { standsAt: below - 1 }
        : standingAfter(above.order, above.line, (below - above.order) / 2);
    return { time: writtenAt, standing };
  }

  /**
   * Its author has sent it before, under another id: the first of the two that came is shown, where it stands.
   * Both ids have to be the author's own, in this chat, and both texts have to say the same: else both are
   * shown. An own one from another device is shown as it is there: at its new place.
   */
  async #isRepeat(move: Move, row: TextRow): Promise<boolean> {
    const { chat, message, from, content } = row;
    const isOwn = from.account === this.#core.device.account;
    const isShown = (one: TextRow | null): one is TextRow =>
      one !== null && one.place !== null && isOnScreen(one) && isSameText(one.content, content);
    let isRepeat = false;
    for (const { message: first, mark } of content?.t === 'text' ? (content.again ?? []) : []) {
      const { row: known } = await move.textOf(chat, from.account, first);
      if (known === null) {
        const key = keyOfAgain(from.account, first);
        const other = (await move.get('notes', key)) as Uuid | null;
        const { row: shown } =
          other === null ? { row: null } : await move.textOf(chat, from.account, other);
        // Two devices of its author may have sent it once more.
        if (!isOwn && other !== message && isShown(shown)) isRepeat = true;
        else move.put('notes', key, AGAIN, row.time, message);
      } else if (isShown(known) && isNamed(known, first, mark)) {
        if (isOwn) move.putText({ ...known, sentAgainAs: message }, known.place ?? 0);
        else isRepeat = true;
      }
    }
    if (isOwn) return false;
    // Or the second one has come first.
    const second = (await move.get('notes', keyOfAgain(from.account, message))) as Uuid | null;
    if (second === null) return isRepeat;
    const { row: later } = await move.textOf(chat, from.account, second);
    return isRepeat || isShown(later);
  }

  /**
   * Out of the copy a text comes without an unread mark, also when nobody had opened it on the device of before. So
   * its author is not told that it was seen when it comes once more, but with the next one that is read.
   */
  async #isOfCopy(move: Move, chat: Uuid, by: Uuid, content: ProtectedContent): Promise<boolean> {
    for (const { message } of content.t === 'text' ? (content.again ?? []) : []) {
      const { row } = await move.textOf(chat, by, message);
      if (row !== null && isFromCopy(row)) return true;
    }
    return false;
  }

  /**
   * The person has read what stands up to the newest text of the other one. The server hears of it, but for
   * a request: whoever asks does not learn that it was looked at.
   */
  hasRead(move: Move, chat: Uuid, message: Uuid): void {
    const row = move.chat(chat);
    if (row?.kind !== 'dm' || (row.read !== null && message <= row.read)) return;
    if (row.isRequest || row.waitsForYes) return;
    if (row.people.some((one) => this.#kept.blocked.has(one))) return;
    move.changeChat(chat, { read: message });
    putErrand(move, { do: 'read', chat, message });
  }

  /**
   * The server gives each device the order of the texts. A text says which one its author had read last,
   * and where it stood there. When another one stands at that place here, or that one stands elsewhere,
   * two people were given two orders. Texts that merely crossed say the same places. What this device
   * does not hold, it does not judge.
   */
  async #compareOrder(move: Move, chat: Uuid, { authorRead, place }: OpenedText): Promise<void> {
    const row = move.chat(chat);
    if (authorRead === null || row === null || row.orderDiffersAt !== null) return;
    const { place: at, message, mark } = authorRead;
    if (at <= row.cleared) return;
    const near = await move.lines(chat, { after: at - 0.1, before: at + 0.1 });
    const here = near.find(({ line }) => line.type === 'text' && line.place === at)?.line;
    const isOther = here?.type === 'text' && !isNamed(here, message, mark);
    const known = isOther ? null : ((await move.get('texts', message)) as Line | null);
    const isElsewhere =
      known?.type === 'text' && known.chat === chat && known.place !== null && known.place !== at;
    if (isOther || isElsewhere || at >= place) move.changeChat(chat, { orderDiffersAt: place });
  }

  /** The other one has said yes. What rested for that goes. */
  async hasAnswered(move: Move, chat: Uuid): Promise<void> {
    if (move.chat(chat)?.hasOutgoing !== true) return;
    for (const row of await move.waiting(chat)) {
      if (restsForAnswer(row)) move.putOutgoing({ ...row, state: 'not_sent', refusal: null });
    }
  }
  /**
   * How far the other one of two people had read when they wrote this. The word stands inside the text, so
   * no server makes it say more. Where another text stands at that place here, it says nothing. Nor does a
   * text of their own: after the server was set back, one of this person may stand before it that never came
   * to them. Of those `readOfOther` tells.
   */
  async #hadRead(move: Move, chat: Uuid, text: OpenedText): Promise<void> {
    const { authorRead, from } = text;
    const row = move.chat(chat);
    if (row?.kind !== 'dm' || from.account === this.#core.device.account) return;
    const { answered = 0 } = row;
    if (row.answered === undefined) move.changeChat(chat, { answered });
    await this.#hadReadOfOther(move, row, text);
    if (authorRead === null) return;
    const { place: at, message, mark } = authorRead;
    const near = await move.lines(chat, { after: at - 0.1, before: at + 0.1 });
    const there = near.find(({ line }) => line.type === 'text' && line.place === at)?.line;
    const named = there === undefined ? await move.ownText(message) : null;
    const here = named?.chat === chat && named.place === at ? named : there;
    if (here?.type === 'text' && !isNamed(here, message, mark)) return;
    // A place that is not before the text itself is one of a chat that has less since then.
    const isBefore = at < text.place;
    const isOwn = here?.type === 'text' && here.from.account === this.#core.device.account;
    if (isOwn && isBefore && at > (move.chat(chat)?.answered ?? 0))
      move.changeChat(chat, { answered: at });
    await this.#theyHad(move, chat, authorRead);
  }
  /** Whatever was in doubt about this very text, they had it. Gives its place. */
  async #theyHad(
    move: Move,
    chat: Uuid,
    { message, mark }: { message: Uuid; mark: Hash | null },
  ): Promise<number | null> {
    const text = await move.ownText(message);
    if (text?.chat !== chat || !isNamed(text, message, mark)) return null;
    if (text.state === 'sent' && (text.isUnsure != null || text.goesTo !== undefined)) {
      const rest = staysHere(text);
      move.putText({ ...rest, isUnsure: null }, text.place ?? (await orderOf(move, text)));
    }
    return text.place;
  }
  /**
   * Where something of this person stands that has no place of its own: a text by its order on the screen, a
   * word that takes a text back by what was noted when it went.
   */
  async #standsAt(
    move: Move,
    chat: Uuid,
    { message, mark }: { message: Uuid; mark: Hash | null },
  ): Promise<number | null> {
    const text = await move.ownText(message);
    if (text === null) {
      const word = await move.get('notes', keyOfTold(chat, message));
      return typeof word === 'number' ? word : null;
    }
    if (text.chat !== chat || !isNamed(text, message, mark)) return null;
    const order = await orderOf(move, text);
    return order > 0 && order < UNPLACED ? Math.floor(order) : null;
  }
  /**
   * The newest own text the other one had read, and how many had never come to them up to there. Which ones
   * nobody can say: those since the last word of that device are in doubt when there are more than before.
   */
  async #hadReadOfOther(
    move: Move,
    { chat, missed = {}, missedWords = {} }: ChatRow,
    { from, readOfOther, missedOfOther }: OpenedText,
  ): Promise<void> {
    if (readOfOther === null) return;
    const known = missed[from.device];
    const had = await this.#theyHad(move, chat, readOfOther);
    const place = had ?? (await this.#standsAt(move, chat, readOfOther));
    const saidFor = Math.max(missedWords[from.device] ?? 0, known?.count ?? 0);
    const sayAgain = async (): Promise<void> => {
      if (missedOfOther <= saidFor) return;
      // A word that took a text back may be what they missed. It has no line of its own.
      const [last] = known === undefined ? [] : await this.#ownAt(move, chat, known.place);
      await this.#hasMissed(move, chat, last?.time ?? 0);
      const words = { ...missedWords, [from.device]: missedOfOther };
      move.changeChat(chat, { missedWords: words });
    };
    // That text was deleted here with its conversation. Which others they missed, a later answer says.
    if (place === null) return sayAgain();
    const before = known ?? { count: 0, place };
    if (missedOfOther > before.count) {
      // After the server was set back two may stand at one place: the other one of them is in doubt as well.
      const since = { ...(known === undefined ? {} : { after: known.place }), before: place + 0.5 };
      for (const { order, line } of await move.lines(chat, since)) {
        const isOwn = line.type === 'text' && line.from.account === this.#core.device.account;
        if (!isOwn || line.state !== 'sent' || line.isUnsure != null) continue;
        if (line.message === readOfOther.message) continue;
        move.putText({ ...line, isUnsure: 'end' }, order);
      }
      if (known === undefined || place > known.place) await sayAgain();
    }
    const now = {
      count: Math.max(before.count, missedOfOther),
      place: Math.max(before.place, place),
    };
    move.changeChat(chat, { missed: { ...missed, [from.device]: now } });
    if (place > (move.chat(chat)?.answered ?? 0)) move.changeChat(chat, { answered: place });
  }

  async #ownAt(move: Move, chat: Uuid, place: number): Promise<TextRow[]> {
    const near = await move.lines(chat, { after: place - 0.1, before: place + 0.1 });
    const { account } = this.#core.device;
    return near.flatMap(({ line }) =>
      line.type === 'text' && line.place === place && line.from.account === account ? [line] : [],
    );
  }

  /** Of a text that goes with its conversation: whoever still has it may have to hear that it is gone. */
  #stillRemoved(move: Move, { people }: ChatRow, line: TextRow): void {
    const { message, removedAt, writtenFor, sealedFor = null } = line;
    const mark = markOf(line);
    const person = people.find((one) => one !== this.#core.device.account);
    if (removedAt === undefined || writtenFor === null || person === undefined) return;
    const removed: RemovedText = { message, person, removedAt, writtenFor, sealedFor, mark };
    move.put('notes', keyOfRemoved(message), REMOVED, removedAt, removed);
  }

  /**
   * The person lets a word go that was to take a text back, and nobody has heard it: the text stands, and no
   * later chat takes it back either.
   */
  async standsAgain(move: Move, chat: Uuid, message: Uuid): Promise<void> {
    const words = await move.waiting(chat);
    if (words.some(({ content }) => content.t === 'remove' && content.message === message)) return;
    const own = (await move.lines(chat)).find(
      ({ line }) =>
        line.type === 'text' &&
        line.message === message &&
        line.from.account === this.#core.device.account,
    );
    if (own?.line.type === 'text') {
      if (own.line.state === 'removed' || own.line.removedAt === undefined) return;
      const line = { ...own.line };
      delete line.removedAt;
      move.putText(line, own.order);
    }
    move.put('notes', keyOfRemoved(message), REMOVED, 0, null);
  }

  /** Deleted texts are known when they come once more, but not for ever. */
  async #forgetDeleted(move: Move): Promise<void> {
    const old = { before: this.#now() - CLIENT_PACE.wordsAgainSeconds };
    for (const { key, order } of await this.#kept.list('notes', REMOVED, old)) {
      move.put('notes', key, REMOVED, order, null);
    }
    for (const { key, order } of await this.#kept.list('notes', SAID, old)) {
      move.put('notes', key, SAID, order, null);
    }
    const before = this.#now() - CLIENT_PACE.deletedKnownSeconds;
    for (const { key, order } of await this.#kept.list('notes', DELETED, { before })) {
      move.put('notes', key, DELETED, order, null);
    }
    for (const { key, order } of await this.#kept.list('notes', TOLD, { before })) {
      move.put('notes', key, TOLD, order, null);
    }
    // Those of a version before have no time, and stay.
    for (const { key, order } of await this.#kept.list('notes', DROPPED, { after: 0, before })) {
      move.put('notes', key, DROPPED, order, null);
    }
  }

  /**
   * Takes away what stands in a chat up to a place, by the word of this person alone. `here`: it was
   * asked for on this device, and what was not sent yet goes as well. The keys stay, so the next text can
   * be read. A request is declined by it. The answer: own texts that may still come.
   */
  async clear(move: Move, chat: Uuid, place: number, here: boolean): Promise<Uuid[]> {
    const row = move.chat(chat);
    if (row === null) return [];
    const mayCome: Uuid[] = [];
    await this.#forgetDeleted(move);
    const isOwn = ({ from }: TextRow): boolean => from.account === this.#core.device.account;
    let unread = 0;
    let clearedAt = row.clearedAt ?? 0;
    let isLastGone = false;
    for (const { key, order, line } of await move.lines(chat)) {
      const isText = line.type === 'text';
      // A line that belongs to a text stands a little below it, and goes with it.
      // On another device a text of the copy was deleted by the place that it has in this chat.
      const given = !here && isText ? line.givenPlace : undefined;
      const stands = Math.floor(
        given ?? (isText ? (line.standsAt ?? line.place ?? order) : line.place),
      );
      if (stands <= place || (here && isText && line.place === null)) {
        move.put('texts', key, chat, order, null);
        if (isText && !isOwn(line)) clearedAt = Math.max(clearedAt, line.time);
        if (isText && line.message === row.last?.message) isLastGone = true;
        if (isText && row.kind === 'dm') this.#stillRemoved(move, row, line);
        if (isText && isOwn(line) && line.state !== 'sending') {
          move.changeChat(chat, { hasWritten: true });
        }
        if (isText && line.contentHash !== null) {
          const name = keyOfDeleted(line.from.account, line.message);
          move.put('notes', name, DELETED, line.time, line.contentHash);
        } else if (isText && !isOwn(line)) {
          const name = keyOfDeleted(line.from.account, line.message);
          move.put('notes', name, DELETED, line.time, OF_THE_COPY);
        } else if (isText && isOwn(line) && (line.state !== 'sending' || line.stood != null)) {
          // Its place was not read yet, or it was to go once more: it may still come from the server.
          move.put('notes', keyOfDropped(line.message), DROPPED, this.#now(), true);
          mayCome.push(line.message);
        }
      } else if (isText && !isOwn(line) && isOnScreen(line)) {
        unread += order > row.readPlace ? 1 : 0;
      }
    }
    if (here) {
      // The text with which another chat is about to begin is one of this chat as well.
      for (const waiting of await this.#kept.waiting(chat)) {
        // A text that was taken back before is still taken back for everybody.
        if (!isShown(waiting.content)) continue;
        // Any of them may have been sent before: the server said no, which need not be true, or it was to go
        // once more in another chat. Should it come it is not shown.
        move.put('notes', keyOfDropped(waiting.message), DROPPED, this.#now(), true);
        mayCome.push(waiting.message);
        // It may be on its way now. The server is asked before it is forgotten.
        if (waiting.sealed !== null) move.putOutgoing({ ...waiting, isDropped: true });
        else move.dropOutgoing(waiting.message);
      }
    }
    const last = row.last !== null && row.last.place > place && !isLastGone ? row.last : null;
    const newestOther = (row.newestOther?.place ?? 0) > place ? row.newestOther : null;
    move.changeChat(chat, {
      cleared: Math.max(row.cleared, place),
      ...(clearedAt > 0 ? { clearedAt } : {}),
      orderDiffersAt: (row.orderDiffersAt ?? 0) > place ? row.orderDiffersAt : null,
      isCleared: last === null,
      readPlace: Math.max(row.readPlace, place),
      last,
      newestOther,
      unread,
      isOver: row.isOver || isAsked(row),
      ...(row.kind === 'group' ? { roomName: null } : {}),
    });
    return [...new Set(mayCome)];
  }
  /**
   * Another device of this person has deleted a chat with these own texts in it, and could not know whether
   * they had arrived. They are not shown here either, and one that is there already goes.
   */
  async dropped(move: Move, chat: Uuid, messages: readonly Uuid[]): Promise<void> {
    for (const message of messages) {
      move.put('notes', keyOfDropped(message), DROPPED, this.#now(), true);
      const text = await move.ownText(message);
      if (text?.chat !== chat) continue;
      await move.takeAway(chat, text);
    }
  }
  /**
   * Another device of this person has deleted the chat up to a place. What this one has not read yet is
   * read first, and deleted then: no text is kept back because of a number. A chat that is over brings
   * nothing any more, and so does a group this person is out of.
   */
  async clearDue(move: Move, chat: Uuid): Promise<void> {
    const row = move.chat(chat);
    if (row === null || row.clearTo === null) return;
    const { clearTo, status, isOver, isOutside = false } = row;
    // One that came back and was not let in yet has of it what the copy had, and reads no further for now.
    const isCopied = status === null && row.isOfCopy === true;
    const isSure = isCopied || isOver || isOutside;
    if (!isSure && (status === null || status.place < clearTo)) return;
    move.changeChat(chat, { clearTo: null });
    await this.clear(move, chat, isCopied ? clearTo : Math.min(clearTo, status?.place ?? 0), false);
  }

  /** A text has its place now: it is the newest of its chat, and an own one is on its way no more. */
  placed(move: Move, text: TextRow, place: number): void {
    const { chat, message, from, time, content } = text;
    const isOwn = from.account === this.#core.device.account;
    const state = isOwn && text.state === 'sending' ? 'sent' : text.state;
    const isUnsure = text.isUnsure === 'place' ? null : (text.isUnsure ?? null);
    const isAgain = isOwn && text.state === 'sending' && (text.stoodIn?.length ?? 0) > 0;
    move.putText(
      { ...text, place, state, isUnsure, ...(isAgain ? { wentAgain: true } : {}) },
      place,
    );
    if (isOwn) move.dropOutgoing(message);
    const row = move.chat(chat);
    if (text.standsAt !== undefined) {
      // A text of then. It is the newest of its chat only when nothing was written since.
      const isNewest = row !== null && (row.last === null || row.last.time <= time);
      const last = { message, from: from.account, time, place, content };
      if (isNewest) move.changeChat(chat, { last, isCleared: false });
      return;
    }
    if (row === null || (row.last !== null && row.last.place > place)) return;
    // What came in after this person had written it here is as new as before.
    const isFromHere = from.device === this.#core.device.device;
    const isAllRead = isOwn && (!isFromHere || row.unread === 0);
    move.putChat({
      ...row,
      last: { message, from: from.account, time, place, content },
      isCleared: false,
      ...(isAllRead ? { readPlace: place, unread: 0 } : {}),
    });
    if (isAllRead && row.newestOther !== null) this.hasRead(move, chat, row.newestOther.message);
  }

  /** Whether its author has taken a text away, in a word that was read before the text stood where it does. */
  async isTakenBack(move: Move, by: Uuid, message: Uuid): Promise<boolean> {
    return (await move.get('notes', keyOfDeleted(by, message))) === TAKEN_BACK;
  }
  /** Only its author takes a text away. */
  async remove(move: Move, chat: Uuid, message: Uuid, by: Uuid, mark: Hash | null): Promise<void> {
    const { row: text } = await move.textOf(chat, by, message);
    // Other words of the same author under the same id: the text that is meant is not here.
    if (text !== null && !hasMark(text, mark, move.chat(chat)?.kind ?? 'group')) return;
    if (text === null) {
      // Taken away before this device had it: now its place is explained, and should it come it is not shown.
      const key = keyOfMissing(chat, message);
      if ((await move.get('texts', key)) !== null) move.put('texts', key, chat, 0, null);
      await this.#forgetDeleted(move);
      move.put('notes', keyOfDeleted(by, message), DELETED, this.#now(), TAKEN_BACK);
      return;
    }
    if (text.removeToken !== null) {
      putErrand(move, { do: 'clear', chat, message, token: text.removeToken });
    }
    const gone: TextRow = {
      ...text,
      content: null,
      files: [],
      state: 'removed',
      removeToken: null,
      ...(by === this.#core.device.account ? { removedAt: text.removedAt ?? this.#now() } : {}),
    };
    move.putText(gone, text.place ?? (await orderOf(move, text)));
    const last = move.chat(chat)?.last;
    if (last?.message === message && last.from === by) {
      move.changeChat(chat, { last: { ...last, content: null } });
    }
  }

  /**
   * A period came that this device was invited to, and its invitation does not open here. The chat is
   * counted on to its beginning and cannot be read any more: the period after it ends that.
   */
  async leftBehind(move: Move, chat: Uuid, period: number, place: number): Promise<void> {
    const row = move.chat(chat);
    if (row?.status == null) return;
    await this.#skip(move, row, place, true);
    const status = move.chat(chat)?.status ?? row.status;
    // It never goes back, whatever period the server names.
    move.changeChat(chat, {
      status: { ...status, period: Math.max(period, status.period), place },
    });
  }

  /** What a chat is after this device joined it. */
  async joined(
    move: Move,
    row: ChatRow,
    status: ChatBrief,
    people: readonly Uuid[],
    at: UnixSeconds,
  ): Promise<void> {
    const isRestart = row.status !== null || row.outside !== null;
    move.putChat({
      ...row,
      status,
      people,
      isNew: false,
      outside: null,
      notJoined: null,
      unopened: null,
      takenAt: status.place,
      begunAt: null,
      trouble: null,
      ...CHANGE_IS_IN,
      wantsRenewal: true,
      follows: null,
    });
    this.#kept.isOpen(row.chat, true);
    const { follows = null } = row;
    if (follows !== null && move.chat(follows)?.status != null) {
      await this.#kept.follows(move, row.chat, follows);
      await this.#kept.letGo(follows);
    }
    if (isRestart) {
      // Somebody who came back with a passkey may have written first, and began the chat anew with that.
      const other = people.find((one) => one !== this.#core.device.account);
      const isOfTwo = row.kind === 'dm' && other !== undefined;
      const back = isOfTwo ? (await this.broughtBack(other)).at(-1) : undefined;
      if (back !== undefined) await this.#hasReturned(move, row.chat, status.place, back);
      await unsureAfterEnd(move, row.chat);
      this.#note(move, { type: 'restarted', chat: row.chat, place: status.place, at });
    }
  }
}
