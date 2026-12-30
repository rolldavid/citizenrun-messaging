import { ProtectedError } from '../types.ts';
import type {
  ChatBrief,
  ChatKind,
  Opened,
  OpenedChange,
  OpenedText,
  ProtectedContent,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { readContent } from './content.ts';
import { stepAfter } from './errors.ts';
import type { Step } from './errors.ts';
import { putErrand } from './errands.ts';
import type { Kept, Move } from './kept.ts';
import { CLIENT_PACE } from './pace.ts';
import type { Arrived } from './post.ts';
import type { ChatRow, NoteRow, TextRow } from './rows.ts';

// What came is opened in the order of its places, and stored with the state of the keys in one
// transaction. A place is passed once and for all: either its text is stored, or a line says what is
// missing there.

export function newChat(chat: Uuid, kind: ChatKind): ChatRow {
  return {
    chat,
    kind,
    conversation: null,
    room: null,
    people: [],
    isRequest: false,
    isNew: false,
    status: null,
    outside: null,
    reported: 0,
    takenAt: null,
    pending: null,
    trouble: null,
    lists: 0,
    newestLists: 0,
    wantsRenewal: false,
    wantsChange: false,
    passed: 0,
    heardSince: [],
    name: null,
    last: null,
    hasOutgoing: false,
    unread: 0,
    readPlace: 0,
  };
}

/** Handles of files are sealed anew each time: of two texts with files nobody can say it. */
const isSameText = (known: TextRow, content: ProtectedContent, text: OpenedText): boolean =>
  known.files.length + text.files.length === 0 &&
  known.replyTo === text.replyTo &&
  known.content !== null &&
  JSON.stringify(readContent(known.content, 0)) === JSON.stringify(content);

/** Why reading stands still before a place. */
export type Halt =
  | { step: Exclude<Step, 'pass'>; place: number }
  /** Somebody began a new period there: this device needs its invitation. */
  | { step: 'join'; place: number; period: number };

/** What the own devices tell each other. The engine reads it. */
export type OwnNote = (move: Move, text: OpenedText) => Promise<void>;

export class Reader {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #now: () => UnixSeconds;
  readonly #ownNote: OwnNote;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    now: () => UnixSeconds;
    ownNote: OwnNote;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#now = input.now;
    this.#ownNote = input.ownNote;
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
    const row = move.chat(chat);
    if (row?.status == null || item.place <= row.status.place) return null;
    const { place, at } = item;
    if (item.type === 'ended') {
      await this.#skip(move, row, place, item.lostChange);
      this.#note(move, {
        type: 'missing',
        chat,
        place,
        at,
        texts: null,
        since: row.last?.time ?? null,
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
      });
    }
    if (item.type === 'gone') {
      await this.#skip(move, row, place, false);
      return null;
    }
    if (item.period > row.status.period) return { step: 'join', place, period: item.period };
    if (item.type === 'start') {
      await this.#skip(move, row, place, false);
      return null;
    }
    if (item.period < row.status.period || row.status.state === 'broken') {
      await this.#skip(move, row, place, false);
      if (item.kind === 'text') this.#note(move, { type: 'unreadable', chat, place, at });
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
    move.took(opened);
    move.changeChat(chat, { status: opened.status });
    await this.#take(move, chat, item.at, opened);
    return null;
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

  #note(move: Move, note: NoteRow): void {
    // What is missing stands above the text that tells of it. No two lines have the same order.
    const order = note.type === 'missing' ? note.place - 0.5 : note.place;
    move.put('texts', `${note.chat}/${note.place}/${note.type}`, note.chat, order, note);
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
        });
        if (missing > 0) {
          this.#note(move, {
            type: 'missing',
            chat,
            place,
            at,
            texts: missing,
            since: row?.last?.time ?? null,
          });
        }
        if (row?.kind === 'own') await this.#ownNote(move, item);
        else await this.#text(move, chat, at, item);
        return;
      }
      case 'change':
        this.#change(move, chat, at, item);
        return;
      case 'out':
        move.changeChat(chat, { pending: null, trouble: 'not_in' });
        this.#kept.isOpen(chat, false);
        return;
      case 'unreadable':
        this.#note(move, { type: 'unreadable', chat, place, at });
    }
  }

  #change(
    move: Move,
    chat: Uuid,
    at: UnixSeconds,
    { by, isOwn, place, roster }: OpenedChange,
  ): void {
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
    move.changeChat(chat, { people, ...(isOwn ? { pending: null, wantsRenewal: false } : {}) });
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
      await this.remove(move, chat, content.message, from.account);
      return;
    }
    if (content.t === 'group_name') {
      move.changeChat(chat, { name: content.name });
      this.#note(move, { type: 'named', chat, place, at, by: from.account, name: content.name });
      return;
    }
    if (content.t === 'leave') {
      this.#note(move, { type: 'left', chat, place, at, by: from.account });
      return;
    }
    const { key, row: known } = await move.textOf(chat, from.account, message);
    if (known !== null && known.place !== null) {
      // The first one counts. The same again says nothing new; another text under its id is not passed
      // over in silence, or two people could be shown different texts without a trace.
      if (!isSameText(known, content, text)) {
        this.#note(move, { type: 'unreadable', chat, place, at });
      }
      return;
    }
    const isOwn = from.account === this.#core.device.account;
    const row: TextRow = known ?? {
      type: 'text',
      key,
      chat,
      message,
      from,
      // Nobody writes from tomorrow to stand above all others.
      time: Math.min(text.time, at),
      place,
      replyTo: text.replyTo,
      content,
      files: text.files,
      state: isOwn ? 'sent' : 'read',
      removeToken: null,
    };
    this.placed(move, row, place);
    if (isOwn) return;
    move.changeChat(chat, { unread: (move.chat(chat)?.unread ?? 0) + 1 });
  }

  /** A text has its place now: it is the newest of its chat, and an own one is on its way no more. */
  placed(move: Move, text: TextRow, place: number): void {
    const { chat, message, from, time, content } = text;
    const isOwn = from.account === this.#core.device.account;
    const state = isOwn && text.state === 'sending' ? 'sent' : text.state;
    move.putText({ ...text, place, state }, place);
    if (isOwn) move.dropOutgoing(message);
    const row = move.chat(chat);
    if (row === null || (row.last !== null && row.last.place > place)) return;
    move.putChat({
      ...row,
      last: { message, from: from.account, time, place, content },
      // Whoever writes has read what stands above it.
      ...(isOwn ? { readPlace: place, unread: 0 } : {}),
    });
  }

  /** Only its author takes a text away. */
  async remove(move: Move, chat: Uuid, message: Uuid, by: Uuid): Promise<void> {
    const { row: text } = await move.textOf(chat, by, message);
    if (text === null) return;
    if (text.removeToken !== null) {
      putErrand(move, { do: 'clear', chat, message, token: text.removeToken });
    }
    const gone: TextRow = {
      ...text,
      content: null,
      files: [],
      state: 'removed',
      removeToken: null,
    };
    move.putText(gone, text.place ?? 0);
    const last = move.chat(chat)?.last;
    if (last?.message === message && last.from === by) {
      move.changeChat(chat, { last: { ...last, content: null } });
    }
  }

  /** What a chat is after this device joined it. */
  joined(
    move: Move,
    row: ChatRow,
    status: ChatBrief,
    people: readonly Uuid[],
    at: UnixSeconds,
  ): void {
    const isRestart = row.status !== null || row.outside !== null;
    move.putChat({
      ...row,
      status,
      people,
      isNew: false,
      outside: null,
      takenAt: status.place,
      trouble: null,
      pending: null,
      wantsRenewal: true,
    });
    this.#kept.isOpen(row.chat, true);
    if (isRestart) {
      this.#note(move, { type: 'restarted', chat: row.chat, place: status.place, at });
    }
  }
}
