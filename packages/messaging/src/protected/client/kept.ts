import { ProtectedError } from '../types.ts';
import type {
  ChatBrief,
  DeviceRef,
  Hash,
  Moved,
  ProtectedCore,
  StateWrite,
  UnixSeconds,
  Uuid,
  StateRecord,
} from '../types.ts';
import { fromBase64Url, fromUtf8, toBase64Url, toUtf8 } from './bytes.ts';
import { UNPLACED, isSameEnvelope, isSamePending, isStill, keyOfNote, keyOfText } from './rows.ts';
import type { OutgoingChange } from './post.ts';
import type { ChatRow, Line, LineStand, OutgoingRow, TextRow } from './rows.ts';
import { CLIENT_PACE } from './pace.ts';
import type { Why } from './rests.ts';
import type { DeviceStore, Part, StoreChange, Table } from './store.ts';

// The core and the store move together. A move is one or more calls of the core and one transaction
// that holds everything they gave. Moves follow each other, never side by side: the core writes its own
// record with almost every call, and an older one must not be stored after a newer one.
//
// Nothing of a move may wait for the network, and nothing of it is told or sent before it is stored.

const BYTES = 'bytes_';

/** JSON that may hold bytes. Only what this device has checked or made itself comes here. */
export function pack(value: unknown): Uint8Array {
  return toUtf8(
    JSON.stringify(value, (_key, held: unknown) =>
      held instanceof Uint8Array ? { [BYTES]: toBase64Url(held) } : held,
    ),
  );
}
export function unpack(bytes: Uint8Array): unknown {
  return JSON.parse(fromUtf8(bytes), (_key, held: unknown) => {
    if (typeof held !== 'object' || held === null || !(BYTES in held)) return held;
    return typeof held[BYTES] === 'string' ? fromBase64Url(held[BYTES]) : held;
  }) as unknown;
}

type AppTable = Exclude<Table, 'core'>;
type Change = { table: AppTable; key: string; group: string; order: number; value: unknown };
const nameOf = (table: AppTable, key: string): string => `${table}/${key}`;

/** What one move collects. It reads what the same move has written before. */
export class Move {
  readonly #kept: Kept;
  readonly writes = new Map<string, StateWrite>();
  readonly changes = new Map<string, Change>();
  readonly chats = new Map<Uuid, ChatRow | null>();
  readonly moved = new Map<Uuid, Followed | null>();
  constructor(kept: Kept) {
    this.#kept = kept;
  }

  get device(): DeviceRef {
    return this.#kept.core.device;
  }
  /** The identity the other one of two people has in the group as it stands. The chat is open. */
  async otherIn(chat: Uuid, now: UnixSeconds): Promise<Hash | null> {
    if (this.chat(chat)?.kind !== 'dm') return null;
    const { binding } = await this.#kept.core.chats.status(chat, now);
    const other = binding.roster.find(({ account }) => account !== this.device.account);
    return other?.identity ?? null;
  }
  /** Takes what a call of the core gave to store, and gives the call's answer on. */
  took<T extends Moved>(moved: T): T {
    for (const write of moved.writes) this.writes.set(write.key, write);
    return moved;
  }

  get(table: AppTable, key: string): Promise<unknown> {
    const change = this.changes.get(nameOf(table, key));
    return change === undefined ? this.#kept.get(table, key) : Promise.resolve(change.value);
  }
  /** `null` takes it away. */
  put(table: AppTable, key: string, group: string, order: number, value: unknown): void {
    this.changes.set(nameOf(table, key), { table, key, group, order, value });
  }

  chat(chat: Uuid): ChatRow | null {
    const row = this.chats.get(chat);
    return row === undefined ? (this.#kept.chats.get(chat) ?? null) : row;
  }
  /** Where an id leads, with what this move has written. Null: it leads nowhere. */
  leadOf(id: Uuid): Followed | null {
    const lead = this.moved.get(id);
    return lead === undefined ? (this.#kept.moved.get(id) ?? null) : lead;
  }
  /**
   * An id is a chat, or it leads to one, and never both: else whoever asks for the chat is given another
   * one's lines. The store holds one row for an id, and here neither is written over the other.
   */
  putChat(given: ChatRow): void {
    if (this.leadOf(given.chat) !== null) throw new Error('This id leads to another chat.');
    const row = given.isAccepted ? { ...given, waitsForYes: false } : given;
    this.chats.set(row.chat, row);
    this.put('chats', row.chat, '', 0, row);
  }
  changeChat(chat: Uuid, change: Partial<ChatRow>): void {
    const row = this.chat(chat);
    if (row !== null) this.putChat({ ...row, ...change });
  }
  /**
   * What the core says of a chat that nothing was read in. One that cannot be read any more is counted on
   * here alone: where it stands and which period came last is what its row says, and not the core.
   */
  stands(chat: Uuid, status: ChatBrief): void {
    const was = this.chat(chat)?.status ?? null;
    const isCountedHere = was?.state === 'broken' && status.state === 'broken';
    const { period, place } = isCountedHere ? was : status;
    this.changeChat(chat, { status: { ...status, period, place } });
  }
  dropChat(chat: Uuid): void {
    this.chats.set(chat, null);
    this.put('chats', chat, '', 0, null);
  }

  /** A text is not shown any more, and the newest line of its chat is another one when it was this. */
  async takeAway(chat: Uuid, { key, message }: TextRow): Promise<void> {
    this.put('texts', key, chat, 0, null);
    if (this.chat(chat)?.last?.message !== message) return;
    const before = (await this.lines(chat)).findLast(
      ({ line }) => line.type === 'text' && line.place !== null && line.message !== message,
    )?.line;
    if (before?.type !== 'text' || before.place === null) {
      this.changeChat(chat, { last: null, isCleared: true });
      return;
    }
    const { from, time, place, content } = before;
    this.changeChat(chat, {
      last: { message: before.message, from: from.account, time, place, content },
    });
  }
  /** Whoever still asks for the first chat gets the second. `up`: so far its lines were moved up there. */
  leaveFor(from: Uuid, to: Uuid, up = 0): void {
    const row = this.chat(from);
    const { status = null, waitsForYes = true, pending = null } = row ?? {};
    const isUnproven = row !== null && neverOpened(row);
    this.dropChat(from);
    // The core still has the change or the period that was under way, and makes no other one before it has
    // an answer. The text that was to go with a period has gone over with the others.
    let change: OutgoingChange | null = null;
    if (pending?.way === 'change') change = pending;
    if (pending?.way === 'period') change = { ...pending, text: null, isLeft: true };
    this.lead(from, { to, up, status, waitsForYes, isUnproven, change });
  }
  lead(from: Uuid, followed: Followed): void {
    if (this.chat(from) !== null) throw new Error('This id is one of a chat.');
    for (let to: Uuid | undefined = followed.to; to !== undefined; to = this.leadOf(to)?.to) {
      if (to === from) throw new Error('This id would lead to itself.');
    }
    this.moved.set(from, followed);
    this.put('chats', from, LEADS, 0, { from, ...followed });
  }
  /**
   * The server goes on with a chat another one had followed. Its id is that of a chat again, and what led
   * to it leads to the other one. Gives where this device stood in it: the core has kept that.
   */
  comesBack(chat: Uuid): Pick<Followed, 'status' | 'waitsForYes' | 'change'> {
    const followed = this.leadOf(chat);
    if (followed === null) return { status: null, waitsForYes: true };
    this.moved.set(chat, null);
    this.put('chats', chat, '', 0, null);
    for (const from of this.#kept.moved.keys()) {
      const one = this.leadOf(from);
      if (one?.to === chat) this.lead(from, { ...one, to: followed.to, up: one.up + followed.up });
    }
    return followed;
  }

  /** The lines of a chat, with what this move has written there. */
  async lines(
    chat: Uuid,
    part: { after?: number; before?: number } = {},
  ): Promise<{ key: string; order: number; line: Line }[]> {
    const { after = -Infinity, before = Infinity } = part;
    const lines = new Map(
      (await this.#kept.lines(chat, part)).map(({ order, line }) => {
        const key = line.type === 'text' ? line.key : keyOfNote(line);
        return [key, { key, order, line }];
      }),
    );
    for (const { table, key, group, order, value } of this.changes.values()) {
      if (table !== 'texts' || group !== chat) continue;
      if (value === null) lines.delete(key);
      else if (order > after && order < before) lines.set(key, { key, order, line: value as Line });
    }
    return [...lines.values()];
  }

  /** What waits in a chat in its order, with what this move has written there. */
  async waiting(chat: Uuid): Promise<OutgoingRow[]> {
    const rows = new Map((await this.#kept.outgoing(chat)).map((row) => [row.message, row]));
    for (const { table, key, group, value } of this.changes.values()) {
      if (table !== 'outgoing') continue;
      if (value === null || group !== chat) rows.delete(key);
      else rows.set(key, value as OutgoingRow);
    }
    return [...rows.values()].sort((one, two) => one.number - two.number);
  }

  /** An own text: its id was made here. */
  async ownText(message: Uuid): Promise<TextRow | null> {
    const row = (await this.get('texts', message)) as TextRow | null;
    return row?.from.account === this.#kept.core.device.account ? row : null;
  }
  /**
   * A text by its sender and its id. An id is no secret: somebody else may use it a second time, and
   * neither text takes the place of the other.
   */
  async textOf(
    chat: Uuid,
    account: Uuid,
    message: Uuid,
  ): Promise<{ key: string; row: TextRow | null }> {
    const first = (await this.get('texts', message)) as TextRow | null;
    if (first === null) return { key: message, row: null };
    if (first.chat === chat && first.from.account === account) return { key: message, row: first };
    const key = keyOfText(chat, account, message);
    return { key, row: (await this.get('texts', key)) as TextRow | null };
  }
  /** No line stands in a chat its author is not in, nor one this person has written for somebody else. */
  putText(row: TextRow, order: number): void {
    const { kind = null, people = [] } = this.chat(row.chat) ?? {};
    if (kind === 'dm') {
      const { from, writtenFor } = row;
      const isOwn = from.account === this.device.account;
      const isFor =
        writtenFor?.kind === 'dm' && (people.length === 0 || people.includes(writtenFor.person));
      if (isOwn ? !isFor : !people.includes(from.account)) {
        throw new ProtectedError('binding_mismatch');
      }
    }
    this.put('texts', row.key, row.chat, row.standsAt ?? order, row);
  }
  outgoing(message: Uuid): Promise<OutgoingRow | null> {
    return this.get('outgoing', message) as Promise<OutgoingRow | null>;
  }
  /**
   * A text that waited when somebody read it, as it waits now. Null: it waits no more, or in another chat,
   * or it was encrypted anew. What was decided for it then is not done any more.
   */
  async stillWaits(was: OutgoingRow): Promise<OutgoingRow | null> {
    const now = await this.outgoing(was.message);
    return now?.chat === was.chat && isSameEnvelope(now.sealed, was.sealed) ? now : null;
  }
  putOutgoing(row: OutgoingRow): void {
    this.put('outgoing', row.message, row.chat, row.number, row);
  }
  dropOutgoing(message: Uuid): void {
    this.put('outgoing', message, '', 0, null);
  }
}

const BLOCKED = 'blocked';
/** Ids that lead to a chat stand beside the chats, each in the row the chat had. */
const LEADS = 'moved';
/** Neither opened nor begun here. Who is in it is known from the server alone. */
export const neverOpened = ({ status, isNew, pending }: ChatRow): boolean =>
  status === null && !isNew && pending === null;

/** Another chat stands in its place, and what stood in it so far above. */
export type Followed = {
  to: Uuid;
  up: number;
  /** Where this device stood there, for the case that it comes back. Null: it was not in it. */
  status: ChatBrief | null;
  /** Whether that chat still waited for this person's yes. */
  waitsForYes: boolean;
  /** It never opened here: only the server had said whose it was. */
  isUnproven: boolean;
  /** The change or the new period of this device that had no answer yet. */
  change?: OutgoingChange | null;
};

export class Kept {
  readonly core: ProtectedCore;
  readonly #store: DeviceStore;
  /** Every chat, for the list and for the decisions. The texts stay in the store. */
  readonly chats = new Map<Uuid, ChatRow>();
  /** People whose texts and chats this device does not show. */
  blocked: ReadonlySet<Uuid> = new Set();
  /** Chats that were begun here while there was one with the same person, and that one. */
  readonly moved = new Map<Uuid, Followed>();
  readonly #open = new Set<Uuid>();
  /** Records of the device itself that a failed transaction left behind: they go with the next one. */
  readonly #owed = new Map<string, StateWrite>();
  #turn: Promise<unknown> = Promise.resolve();
  onStored: (chats: readonly Uuid[]) => void = () => undefined;
  /** Sees what a move has written before it is stored, and may add to it. */
  onChange: (move: Move) => Promise<void> = () => Promise.resolve();
  /** The server fails on this chat again and again, or what it says of it makes no sense. */
  isNotOpened: (chat: Uuid) => boolean = () => false;
  /** What the texts of a chat wait for, and since when. Set by the engine. */
  whyOf: (chat: Uuid) => Why | null = () => null;
  /** Whose lists hold an entry from days ahead, by this clock or by the server's. Their clock may be right. */
  readonly fromAhead = new Set<Uuid>();
  /** The own list says so, or those of two people at once. For a single one nobody sets a clock. */
  get isClockWrong(): boolean {
    return this.fromAhead.has(this.core.device.account) || this.fromAhead.size > 1;
  }
  /** Opens another core, from what is stored. */
  onBroken: () => Promise<void> = () => Promise.resolve();
  #brokenInARow = 0;

  readonly #now: () => UnixSeconds;
  constructor(core: ProtectedCore, store: DeviceStore, now: () => UnixSeconds) {
    this.#now = now;
    this.core = core;
    this.#store = store;
  }

  async begin(): Promise<void> {
    for (const row of await this.list('chats', '')) {
      const chat = row.value as ChatRow;
      this.chats.set(chat.chat, chat);
    }
    this.blocked = new Set((await this.get('notes', BLOCKED)) as Uuid[] | null);
    for (const { value } of await this.list('chats', LEADS)) {
      const { from, ...followed } = value as Followed & { from: Uuid };
      this.moved.set(from, followed);
    }
  }

  #commit({ chats, moved }: Move): void {
    for (const [chat, row] of chats) {
      if (row === null) this.chats.delete(chat);
      else this.chats.set(chat, row);
    }
    for (const [from, followed] of moved) {
      if (followed === null) this.moved.delete(from);
      else this.moved.set(from, followed);
    }
  }

  async list(
    table: AppTable,
    group: string,
    part?: Part,
  ): Promise<{ key: string; order: number; value: unknown }[]> {
    const rows = await this.#store.list(table, group, part);
    return rows.map(({ key, order, bytes }) => ({ key, order, value: unpack(bytes) }));
  }
  async get(table: AppTable, key: string): Promise<unknown> {
    const row = await this.#store.get(table, key);
    return row === null ? null : unpack(row.bytes);
  }
  async lines(chat: Uuid, part?: Part): Promise<{ order: number; line: Line }[]> {
    const rows = await this.list('texts', chat, part);
    return rows.map(({ order, value }) => ({ order, line: value as Line }));
  }
  async outgoing(chat: Uuid): Promise<OutgoingRow[]> {
    return (await this.list('outgoing', chat)).map(({ value }) => value as OutgoingRow);
  }

  /** The chat behind an id that a screen still holds. */
  chatOf(chat: Uuid): Uuid {
    return this.placeOf(chat, 0).chat;
  }
  /** Where a place of a chat is to be found now. */
  placeOf(of: Uuid, place: number): { chat: Uuid; place: number } {
    let now = { chat: of, place };
    for (let next = this.moved.get(of); next !== undefined; next = this.moved.get(next.to)) {
      // Everything from before stands above the first place of the chat that followed.
      now = { chat: next.to, place: next.up === 0 ? now.place : Math.min(now.place - next.up, -1) };
    }
    return now;
  }
  /** The same for a line as a screen has drawn it. Null: it is none of this chat. */
  orderIn(chat: Uuid, { chat: counted, order }: LineStand): number | null {
    const now = this.placeOf(counted, order);
    if (now.chat !== chat) return null;
    // One that waits stands below all others, in whatever chat.
    return order >= UNPLACED ? order : now.place;
  }
  /** What waits in a chat, the text included with which another one begins that is to follow it. */
  async waiting(chat: Uuid): Promise<OutgoingRow[]> {
    // Another one may have taken the place of the one it was begun after.
    const next = [...this.chats.values()].filter(
      ({ previous }) => previous !== null && this.chatOf(previous) === chat,
    );
    const first = await Promise.all(next.map((one) => this.outgoing(one.chat)));
    return [...first.flat(), ...(await this.outgoing(chat))];
  }

  /** Loads a chat into the core if it is not there. Only within a move. */
  async open(chat: Uuid): Promise<void> {
    if (this.#open.has(chat)) return;
    const records = await this.#store.list('core', `chat/${chat}`);
    await this.core.chats.load(
      chat,
      records.map(({ key, bytes }) => ({ key, value: bytes })),
      this.#now(),
    );
    this.#open.add(chat);
  }
  /**
   * Tells the core that a chat goes on where another one of the same two people ended, so that the first
   * text there says what this device had read here. Only within a move, and with both in the core.
   */
  async follows(move: Move, chat: Uuid, previous: Uuid): Promise<void> {
    await this.open(chat);
    await this.open(previous);
    try {
      move.took(await this.core.chats.follows(chat, previous, this.#now()));
    } catch (error) {
      // It says less to the other one then, and nothing that is not so.
      if (!(error instanceof ProtectedError) || error.code !== 'binding_mismatch') throw error;
    }
  }
  /** The core's records of a chat as they are stored. Only within a move, before the core is asked. */
  async recordsOf(chat: Uuid): Promise<StateRecord[]> {
    const records = await this.#store.list('core', `chat/${chat}`);
    return records.map(({ key, bytes }) => ({ key, value: bytes }));
  }
  /**
   * Puts a chat back to records it had: a new period came to nothing, and nobody has seen anything of it.
   * Only within a move, and only when the chat has sealed nothing since but for that period.
   */
  async putBack(move: Move, chat: Uuid, records: readonly StateRecord[]): Promise<void> {
    const stays = new Set(records.map(({ key }) => key));
    const gone = (await this.recordsOf(chat)).filter(({ key }) => !stays.has(key));
    move.took({ writes: [...gone.map(({ key }) => ({ key, value: null })), ...records] });
    this.#open.delete(chat);
    await this.core.chats.unload(chat);
  }
  /** The core has it now without having loaded it, or has it no longer. */
  isOpen(chat: Uuid, isIt: boolean): void {
    if (isIt) this.#open.add(chat);
    else this.#open.delete(chat);
  }

  /** Decides who is hidden, out of who is now. Every chat may look different afterwards. */
  async hide(
    change: (blocked: Set<Uuid>) => void,
    also: (move: Move) => void = () => undefined,
  ): Promise<void> {
    await this.move((move) => {
      const blocked = new Set(this.blocked);
      change(blocked);
      move.put('notes', BLOCKED, '', 0, [...blocked]);
      also(move);
      return Promise.resolve();
    });
    this.blocked = new Set((await this.get('notes', BLOCKED)) as Uuid[] | null);
    this.onStored([...this.chats.keys()]);
  }

  /**
   * Takes nothing of what the core has just done in a chat. The core has gone on in its memory all the
   * same, so it lets go of the chat at once. Within a move, that asks the core nothing more of this chat.
   */
  async letGo(chat: Uuid): Promise<void> {
    this.#open.delete(chat);
    await this.core.chats.unload(chat);
  }
  /** Lets go of a chat in the core, so that the next move loads it as it was stored. */
  reload(chat: Uuid): Promise<void> {
    return this.move(() => this.letGo(chat));
  }

  /** Reads in turn with the moves: what it gives was all true at one moment. It writes nothing. */
  look<T>(work: () => Promise<T>): Promise<T> {
    const answer = this.#turn.then(work);
    this.#turn = answer.catch(() => undefined);
    return answer;
  }
  /** One move. If anything of it fails, the chats it touched are as they were stored. */
  move<T>(work: (move: Move) => Promise<T>): Promise<T> {
    const answer = this.#turn.then(async () => {
      const move = new Move(this);
      try {
        const given = await work(move);
        await this.onChange(move);
        await this.#store.write(this.#changesOf(move));
        this.#owed.clear();
        // Only a move that took something from the core says that it works.
        if (move.writes.size > 0) this.#brokenInARow = 0;
        this.#commit(move);
        return { given, touched: this.#touchedBy(move) };
      } catch (error) {
        await this.#undo(move);
        if (error instanceof ProtectedError && error.code === 'internal') {
          // The first error is the one that is told.
          await this.#mend().catch(() => undefined);
        }
        throw error;
      }
    });
    this.#turn = answer.catch(() => undefined);
    return answer.then(({ given, touched }) => {
      if (touched.length > 0) this.onStored(touched);
      return given;
    });
  }
  /**
   * The way to write what was decided before the server was asked. `was`: the chat as it was read then. It
   * says only which chat was meant, and nothing of it is written back: `work` is given the row of now. When
   * the chat is another one by then, of other people or in another period, nothing is done. True: it was.
   */
  still(was: ChatRow, work: (move: Move, now: ChatRow) => Promise<unknown>): Promise<boolean> {
    return this.move(async (move) => {
      const now = move.chat(was.chat);
      if (now === null || !isStill(was, now)) return false;
      return (await work(move, now)) !== false;
    });
  }
  /** The same for a change or a beginning of this device: only while it is the one that is on its way. */
  stillPending(
    chat: Uuid,
    pending: OutgoingChange,
    work: (move: Move, now: ChatRow) => Promise<unknown>,
  ): Promise<boolean> {
    return this.move(async (move) => {
      const now = move.chat(chat);
      if (now === null || !isSamePending(now.pending, pending)) return false;
      return (await work(move, now)) !== false;
    });
  }

  /** Ends when every move that was asked for has. */
  async settled(): Promise<void> {
    await this.#turn;
  }

  #touchedBy(move: Move): Uuid[] {
    const touched = new Set(move.chats.keys());
    for (const { table, group } of move.changes.values()) {
      if ((table === 'texts' || table === 'outgoing') && group !== '') touched.add(group);
    }
    return [...touched];
  }

  #changesOf(move: Move): StoreChange[] {
    const writes = new Map([...this.#owed, ...move.writes]);
    return [
      ...[...writes.values()].map(({ key, value }): StoreChange => {
        const chat = chatOf(key);
        const group = chat === null ? '' : `chat/${chat}`;
        return {
          table: 'core',
          key,
          row: value === null ? null : { group, order: 0, bytes: value },
        };
      }),
      ...[...move.changes.values()].map(({ table, key, group, order, value }): StoreChange => ({
        table,
        key,
        row: value === null ? null : { group, order, bytes: pack(value) },
      })),
    ];
  }

  /**
   * After an error within the core nothing of it is trusted any more: another one goes on from what is
   * stored, the records of the device itself first. A few times in a row and no more: an input that
   * breaks each one is not helped by it.
   */
  async #mend(): Promise<void> {
    if (this.#brokenInARow >= CLIENT_PACE.coresInARow) return;
    this.#brokenInARow += 1;
    if (this.#owed.size > 0) {
      await this.#store.write(this.#changesOf(new Move(this)));
      this.#owed.clear();
    }
    await this.onBroken();
    this.#open.clear();
  }

  /** The core does not answer any more, and no other one is opened for now. */
  isBroken = false;

  /** After an error of the core outside a move: whether it still answers, and another one if not. */
  mendIfBroken(): Promise<void> {
    const mended = this.#turn.then(async () => {
      try {
        await this.core.lists.own(this.#now());
        this.isBroken = false;
      } catch (error) {
        if (!(error instanceof ProtectedError) || error.code !== 'internal') return;
        this.isBroken = this.#brokenInARow >= CLIENT_PACE.coresInARow;
        await this.#mend();
      }
    });
    this.#turn = mended.catch(() => undefined);
    return this.settled();
  }

  async #undo(move: Move): Promise<void> {
    const chats = new Set<Uuid>(move.chats.keys());
    for (const [key, write] of move.writes) {
      const chat = chatOf(key);
      if (chat === null) this.#owed.set(key, write);
      else chats.add(chat);
    }
    for (const chat of chats) {
      this.#open.delete(chat);
      // It is loaded again when it is needed. A core that is closed has nothing to let go of.
      await this.core.chats.unload(chat).catch((error: unknown) => {
        if (!(error instanceof ProtectedError)) throw error;
      });
    }
  }
}

function chatOf(key: string): Uuid | null {
  return key.startsWith('chat/') ? (key.split('/')[1] ?? null) : null;
}
