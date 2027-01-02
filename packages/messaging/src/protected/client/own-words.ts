// What the devices of one person tell each other, in the group that is theirs alone: their names, which chats the
// person has said yes to, left or deleted. Nothing of it is taken from the server.
import type {
  ChatRequest,
  OpenedText,
  ProtectedContent,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { readOwnWord } from './content.ts';
import type { DeviceSetup } from './devices.ts';
import type { Groups } from './groups.ts';
import type { Kept, Move } from './kept.ts';
import { NAMES } from './own-places.ts';
import { CLIENT_PACE } from './pace.ts';
import type { Reader } from './reading.ts';
import { isPair, newChat, yesNote } from './rows.ts';
import type { ChatRow } from './rows.ts';

/** What the engine does for them. */
type With = {
  /** The chat of the own devices. */
  own: () => Uuid | null;
  deviceName: string;
  put: (move: Move, chat: Uuid, content: ProtectedContent, number: number) => Promise<void>;
  /** The other one of a chat of two. */
  otherOf: (row: ChatRow) => Uuid | null;
  groups: () => Groups;
  reader: () => Reader;
  devices: () => DeviceSetup;
  wantRound: () => void;
};

export class OwnWords {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #now: () => UnixSeconds;
  readonly #with: With;
  constructor(input: { core: ProtectedCore; kept: Kept; now: () => UnixSeconds; with: With }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#now = input.now;
    this.#with = input.with;
  }

  /** The other devices of this person hear it from this one. By the server's word they delete nothing. */
  tellCleared(move: Move, chat: Uuid, place: number, mayCome: readonly Uuid[] = []): Promise<void> {
    const onTheirWay = mayCome.slice(-CLIENT_PACE.onTheirWayInAWord);
    const word = { t: 'own_cleared', chat, place } as const;
    return this.tellOthers(move, onTheirWay.length === 0 ? word : { ...word, onTheirWay });
  }
  /** Nor do they accept anybody by it. */
  async tellAccepted(move: Move, chat: Uuid, request: ChatRequest | null): Promise<void> {
    const row = move.chat(chat);
    const person = row?.kind === 'dm' ? this.#with.otherOf(row) : null;
    if (row === null || person === null) return;
    await this.tellOthers(move, yesNote(row, person, request));
  }
  async tellOthers(move: Move, ...words: readonly ProtectedContent[]): Promise<void> {
    const own = this.#with.own();
    const list = await this.#core.lists.own(this.#now());
    if (own === null || (list?.devices.length ?? 0) < 2) return;
    const before = await this.#kept.outgoing(own);
    const number = (before.at(-1)?.number ?? 0) + 1;
    for (const [at, word] of words.entries()) await this.tellOwn(move, own, word, number + at);
  }

  nameWord(): ProtectedContent {
    const { device } = this.#core.device;
    return { t: 'own_device', device, name: this.#with.deviceName };
  }
  tellOwn(move: Move, chat: Uuid, content: ProtectedContent, number: number): Promise<void> {
    return this.#with.put(move, chat, content, number);
  }
  async welcome(move: Move, own: Uuid): Promise<void> {
    // The new device waits for these words.
    const before = await this.#kept.outgoing(own);
    const number = before.at(-1)?.number ?? 0;
    const chats = [...this.#kept.chats.values()].filter(({ kind }) => kind !== 'own').length;
    // Whom this person has accepted already does not ask on the new device.
    const open = [...this.#kept.chats.values()].filter(
      (row) => row.kind === 'dm' && row.status !== null && !row.waitsForYes && !row.isOver,
    );
    const words = [
      this.nameWord(),
      ...open.flatMap((row) => {
        const person = this.#with.otherOf(row);
        return person === null ? [] : [yesNote(row, person, null)];
      }),
      { t: 'own_summary', contacts: 0, chats } as const,
    ];
    for (const [at, word] of words.entries()) {
      await this.tellOwn(move, own, word, number + 1 + at);
    }
  }
  /** Every chat is brought to the own list, although nobody writes. */
  bringUpToDate(move: Move): void {
    for (const { chat, status } of this.#kept.chats.values()) {
      if (status !== null) move.changeChat(chat, { wantsChange: true });
    }
  }

  /** What another device of this person says, in the own group. */
  async heard(move: Move, { content, from }: OpenedText): Promise<void> {
    const word = readOwnWord(content);
    const self = this.#core.device.device;
    const own = this.#with.own();
    if (word === null || own === null || from.device === self) return;
    if (word.t === 'own_summary') {
      const devices = this.#with.devices();
      if (devices.state !== 'waiting') return;
      devices.state = 'active';
      await this.tellOwn(move, own, this.nameWord(), 1);
      this.#with.wantRound();
      return;
    }
    if (word.t === 'own_chat') {
      const { chat } = this.#kept.placeOf(word.chat, 0);
      if (word.kind === 'group') {
        if ('leftAt' in word) this.#with.groups().leftElsewhere(move, chat, word);
        else if ('pressed' in word) await this.#with.groups().pressedElsewhere(move, chat, word);
        else this.#with.groups().saidElsewhere(move, chat, word.request);
        this.#with.wantRound();
        return;
      }
      // The word may be here before the chat is.
      const people = [this.#core.device.account, word.person];
      if (move.chat(chat) === null) move.putChat({ ...newChat(chat, 'dm'), people });
      const row = move.chat(chat);
      // The server may have given that id to a chat with somebody else.
      if (row?.kind !== 'dm' || !isPair(row.people, people)) return;
      move.changeChat(chat, { isAccepted: true });
      this.#with.wantRound();
      return;
    }
    if (word.t === 'own_cleared') {
      const { chat, place } = this.#kept.placeOf(word.chat, word.place);
      const row = move.chat(chat);
      if (row === null || row.kind === 'own') return;
      // What stood in a chat that another one has followed is above all that will come.
      if (place < 0) await this.#with.reader().clear(move, chat, place, false);
      else {
        move.changeChat(chat, { clearTo: Math.max(row.clearTo ?? 0, place) });
        await this.#with.reader().clearDue(move, chat);
      }
      await this.#with.reader().dropped(move, chat, word.onTheirWay ?? []);
      return;
    }
    if (word.device !== from.device) return;
    const key = `${NAMES}/${word.device}`;
    const isNew = (await this.#kept.get('notes', key)) === null;
    move.put('notes', key, NAMES, 0, [word.device, word.name]);
    const devices = (await this.#core.lists.own(this.#now()))?.devices ?? [];
    const at = devices.findIndex(({ device }) => device === word.device);
    const added = devices[at];
    if (added === undefined) return;
    // One that came back with a passkey was let in by nobody, and any other device brings it in.
    const cameBack = !devices.some(
      ({ device }) => device === added.addedBy && device !== added.device,
    );
    if (added.addedBy === self || (cameBack && isNew)) {
      // It is here, and has left packages. Whoever let it in brings it into the chats.
      this.bringUpToDate(move);
    }
    if (
      added.addedBy !== self &&
      isNew &&
      at > devices.findIndex(({ device }) => device === self)
    ) {
      // It has not heard this one's name yet; whoever let it in has told theirs.
      const before = await this.#kept.outgoing(own);
      await this.tellOwn(move, own, this.nameWord(), (before.at(-1)?.number ?? 0) + 1);
    }
    this.#with.wantRound();
  }
}
