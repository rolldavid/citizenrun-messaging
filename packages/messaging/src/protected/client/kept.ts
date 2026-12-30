import { ProtectedError } from '../types.ts';
import type { Moved, ProtectedCore, StateWrite, UnixSeconds, Uuid } from '../types.ts';
import { fromBase64Url, fromUtf8, toBase64Url, toUtf8 } from './bytes.ts';
import type { ChatRow, Line, OutgoingRow, TextRow } from './rows.ts';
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
  readonly moved = new Map<Uuid, Uuid>();
  constructor(kept: Kept) {
    this.#kept = kept;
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
  putChat(row: ChatRow): void {
    this.chats.set(row.chat, row);
    this.put('chats', row.chat, '', 0, row);
  }
  changeChat(chat: Uuid, change: Partial<ChatRow>): void {
    const row = this.chat(chat);
    if (row !== null) this.putChat({ ...row, ...change });
  }
  dropChat(chat: Uuid): void {
    this.chats.set(chat, null);
    this.put('chats', chat, '', 0, null);
  }

  /** Whoever still asks for the first chat gets the second. */
  leaveFor(from: Uuid, to: Uuid): void {
    this.dropChat(from);
    this.moved.set(from, to);
    this.put('notes', `moved/${from}`, 'moved', 0, { from, to });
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
    const key = `${chat}/${account}/${message}`;
    return { key, row: (await this.get('texts', key)) as TextRow | null };
  }
  putText(row: TextRow, order: number): void {
    this.put('texts', row.key, row.chat, order, row);
  }
  outgoing(message: Uuid): Promise<OutgoingRow | null> {
    return this.get('outgoing', message) as Promise<OutgoingRow | null>;
  }
  putOutgoing(row: OutgoingRow): void {
    this.put('outgoing', row.message, row.chat, row.number, row);
  }
  dropOutgoing(message: Uuid): void {
    this.put('outgoing', message, '', 0, null);
  }
}

const BLOCKED = 'blocked';

export class Kept {
  readonly core: ProtectedCore;
  readonly #store: DeviceStore;
  /** Every chat, for the list and for the decisions. The texts stay in the store. */
  readonly chats = new Map<Uuid, ChatRow>();
  /** People whose texts and chats this device does not show. */
  blocked: ReadonlySet<Uuid> = new Set();
  /** Chats that were begun here while there was one with the same person, and that one. */
  readonly moved = new Map<Uuid, Uuid>();
  readonly #open = new Set<Uuid>();
  /** Records of the device itself that a failed transaction left behind: they go with the next one. */
  readonly #owed = new Map<string, StateWrite>();
  #turn: Promise<unknown> = Promise.resolve();
  onStored: (chats: readonly Uuid[]) => void = () => undefined;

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
    for (const { value } of await this.list('notes', 'moved')) {
      const { from, to } = value as { from: Uuid; to: Uuid };
      this.moved.set(from, to);
    }
  }

  async list(
    table: AppTable,
    group: string,
    part?: Part,
  ): Promise<{ order: number; value: unknown }[]> {
    const rows = await this.#store.list(table, group, part);
    return rows.map(({ order, bytes }) => ({ order, value: unpack(bytes) }));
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
    let now = chat;
    for (let to = this.moved.get(now); to !== undefined; to = this.moved.get(now)) now = to;
    return now;
  }
  /** What waits in a chat, the text included with which another one begins that is to follow it. */
  async waiting(chat: Uuid): Promise<OutgoingRow[]> {
    const next = [...this.chats.values()].find(({ previous }) => previous === chat);
    const first = next === undefined ? [] : await this.outgoing(next.chat);
    return [...first, ...(await this.outgoing(chat))];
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

  /** Lets go of a chat in the core, so that the next move loads it as it was stored. */
  reload(chat: Uuid): Promise<void> {
    return this.move(async () => {
      this.#open.delete(chat);
      await this.core.chats.unload(chat);
    });
  }

  /** One move. If anything of it fails, the chats it touched are as they were stored. */
  move<T>(work: (move: Move) => Promise<T>): Promise<T> {
    const answer = this.#turn.then(async () => {
      const move = new Move(this);
      try {
        const given = await work(move);
        await this.#store.write(this.#changesOf(move));
        this.#owed.clear();
        for (const [chat, row] of move.chats) {
          if (row === null) this.chats.delete(chat);
          else this.chats.set(chat, row);
        }
        for (const [from, to] of move.moved) this.moved.set(from, to);
        return { given, touched: this.#touchedBy(move) };
      } catch (error) {
        await this.#undo(move);
        throw error;
      }
    });
    this.#turn = answer.catch(() => undefined);
    return answer.then(({ given, touched }) => {
      if (touched.length > 0) this.onStored(touched);
      return given;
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
