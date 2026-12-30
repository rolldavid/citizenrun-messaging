import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { ChatKind } from '../../schemas/chats.ts';
import { withThread, without } from '../chats-list.ts';
import type { ChatsList } from '../chats-list.ts';
import type { RoomWindow } from '../room-window.ts';
import type { ChatRow } from '../shapes.ts';
import type { Drafts } from './drafts.ts';
import type { ChatTypes, ChatsFilter, ChatsHost, RoomAccessOf } from './host.ts';

// Where what was read of the chats is kept, and how it is changed there. Nothing of it outlives the
// session: the application clears its client then.

/** The keys of the lists and of the counts. Two prefixes, so that reading the lists again leaves the counts. */
export const chatsKeys = {
  lists: (): QueryKey => ['/v1/chats'],
  list: (filter: ChatsFilter): QueryKey => ['/v1/chats', { filter }],
  unread: (): QueryKey => ['/v1/chats/unread'],
};

export const roomKeys = {
  access: (id: string): QueryKey => [`/v1/rooms/${id}`],
  /** Everything read inside of a room: its messages, its members, who was invited. */
  inside: (id: string): QueryKey => ['/v1/rooms', id],
  messages: (id: string): QueryKey => ['/v1/rooms', id, 'messages'],
};

export type RoomStore<T extends ChatTypes> = ReturnType<typeof createRoomStore<T>>;

export function createRoomStore<T extends ChatTypes>(
  host: Pick<ChatsHost<T>, 'onRoomLost'>,
  drafts: Pick<Drafts, 'drop'>,
) {
  /** Changes what is held of a room its member sees. */
  function changeRoom(
    client: QueryClient,
    roomId: string,
    change: (room: T['room']) => T['room'],
  ): void {
    client.setQueryData<RoomAccessOf<T>>(roomKeys.access(roomId), (held) =>
      held?.access === 'member' ? { ...held, room: change(held.room) } : held,
    );
  }

  function changeWindow(
    client: QueryClient,
    roomId: string,
    change: (window: RoomWindow<T['person'], T['shared']>) => RoomWindow<T['person'], T['shared']>,
  ): void {
    client.setQueryData<RoomWindow<T['person'], T['shared']>>(roomKeys.messages(roomId), (held) =>
      held === undefined ? held : change(held),
    );
  }

  /** Takes from the device what only a member may hold: messages, members, invitations, unsent words. */
  function forgetRoom(client: QueryClient, roomId: string): void {
    const queryKey = roomKeys.inside(roomId);
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
    drafts.drop(roomId);
  }

  /** A room is closed to this person: nothing of it stays on the device. */
  function loseRoom(client: QueryClient, roomId: string): void {
    forgetRoom(client, roomId);
    dropChat(client, 'discussion', roomId);
    dropChat(client, 'group', roomId);
    void client.invalidateQueries({ queryKey: roomKeys.access(roomId) });
    void client.invalidateQueries({ queryKey: chatsKeys.unread() });
    host.onRoomLost(client);
  }

  /** Whether its row in the inbox says that something in it is new. */
  function rowIsUnread(client: QueryClient, roomId: string): boolean {
    return client
      .getQueriesData<ChatsList<T['row']>>({ queryKey: chatsKeys.lists() })
      .some(([, list]) => list?.threads.some(({ id, unread }) => id === roomId && unread) === true);
  }

  /** Changes one row in every list that holds it. */
  function changeChat(
    client: QueryClient,
    kind: ChatKind,
    id: string,
    change: Partial<Pick<ChatRow, 'unread' | 'muted' | 'title'>>,
  ): void {
    client.setQueriesData<ChatsList<T['row']>>({ queryKey: chatsKeys.lists() }, (list) =>
      list === undefined ? list : withThread(list, kind, id, change),
    );
  }

  /** Takes a chat out of every list: it was left, declined or taken away. */
  function dropChat(client: QueryClient, kind: ChatKind, id: string): void {
    client.setQueriesData<ChatsList<T['row']>>({ queryKey: chatsKeys.lists() }, (list) =>
      list === undefined ? list : without(list, kind, id),
    );
  }

  return { changeRoom, changeWindow, forgetRoom, loseRoom, rowIsUnread, changeChat, dropChat };
}
