import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { ChatKind, ChatsUnread } from '../../schemas/chats.ts';
import type { RoomMessageInput } from '../../schemas/room-messages.ts';
import type { SendState } from '../../schemas/rooms.ts';
import type { Refusal, SessionMark } from '../host.ts';
import type { LocalFiles } from '../local-files.ts';
import type { RoomWatchHost } from '../room-watch.ts';
import type { ChatRow, ChatsPage, RoomChanges, RoomMessage, RoomPage } from '../shapes.ts';

/** What the hooks rely on of a room its member sees. */
export type RoomFacts = {
  id: string;
  kind: 'group' | 'discussion';
  /** The membership the messages are read under: another one means they are read again. */
  epoch: number;
  muted: boolean;
  lastReadPosition: number;
  latestPosition: number;
  revision: number;
  send: SendState;
};

/**
 * What the application's answers hold beyond what is read here: how it shows an account and a shared
 * record, a row of its list, a room, what somebody outside is told of one, and its refusals.
 */
export type ChatTypes = {
  person: unknown;
  shared: unknown;
  row: ChatRow;
  room: RoomFacts;
  outside: { access: 'none' };
  code: string;
};

export type RoomAccessOf<T extends ChatTypes> =
  { access: 'member'; room: T['room'] } | T['outside'];

export type ChatsFilter = 'all' | ChatKind;

/** Which messages of a room: those around a place, before or after it, or the newest. */
export type RoomPart = { before: number } | { after: number } | { around: number } | 'newest';

/** The questions to the server. Whose they are is the application's business alone. */
export type ChatRequests<T extends ChatTypes> = {
  chats: (
    filter: ChatsFilter,
    cursor: string | null,
    signal?: AbortSignal,
  ) => Promise<
    ChatsPage<T['row']> & {
      /** The first page has changed since the one the cursor is of. */
      headChanged: boolean;
    }
  >;
  unread: (signal?: AbortSignal) => Promise<ChatsUnread>;
  room: (id: string, signal?: AbortSignal) => Promise<RoomAccessOf<T>>;
  messages: (
    id: string,
    part: RoomPart,
    signal?: AbortSignal,
  ) => Promise<RoomPage<T['person'], T['shared']>>;
  changes: (
    id: string,
    after: number,
    epoch: number,
  ) => Promise<RoomChanges<T['person'], T['shared']>>;
  send: (id: string, input: RoomMessageInput) => Promise<RoomMessage<T['person'], T['shared']>>;
  read: (id: string, epoch: number, position: number) => Promise<unknown>;
};

export type AnsweredRefusal<Code extends string = string> = Refusal<Code> & {
  /** The status its code stands for. */
  status: number;
  /** The status that came over the wire; another one where something between answered. */
  wireStatus: number;
};

export type ChatErrors<Code extends string> = {
  /** Null where no answer came. */
  refusalOf: (error: unknown) => AnsweredRefusal<Code> | null;
  /** What a question ends with that belongs to a session that is over. */
  sessionOver: () => Error;
  isSessionOver: (error: unknown) => boolean;
};

export type ChatsHost<T extends ChatTypes> = {
  requests: ChatRequests<T>;
  errors: ChatErrors<T['code']>;
  socket: RoomWatchHost<QueryClient>['socket'];
  session: SessionMark;
  /** Holds on to the person whose answers `client` keeps; the answer says whether it is still them. */
  holdPerson: (client: QueryClient) => () => boolean;
  app: {
    isFocused: () => boolean;
    isOnline: () => boolean;
    /** Calls the listener each time the connection or the application comes back. */
    onReturn: (listener: () => void) => () => void;
  };
  files: Pick<LocalFiles, 'noteSent' | 'release'>;
  /** What was typed and not sent, on the device, by its chat. */
  drafts: {
    read: (chatId: string) => string;
    write: (chatId: string, text: string) => void;
    remove: (chatId: string) => void;
  };
  now: () => number;
  /** The name by which the list says who wrote. */
  nameOf: (person: T['person']) => string;
  /** Reads again what is on screen of these, also what is on its way for the first time. */
  readAgain: (client: QueryClient, keys: readonly QueryKey[]) => void;
  /** A room is closed to this person: what else the application holds of rooms is out of date. */
  onRoomLost: (client: QueryClient) => void;
};
