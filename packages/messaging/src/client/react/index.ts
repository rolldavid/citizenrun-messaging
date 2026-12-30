import type { QueryClient } from '@tanstack/react-query';
import { createRoomWatch } from '../room-watch.ts';
import { createDrafts } from './drafts.ts';
import type { ChatTypes, ChatsHost } from './host.ts';
import { createAsking, createLists } from './lists.ts';
import { createLive } from './live.ts';
import { createReads } from './reads.ts';
import { createRooms } from './room.ts';
import { createSends } from './sends.ts';
import { chatsKeys, createRoomStore, roomKeys } from './store.ts';

// The chats of an application that is made with React and keeps what it reads with TanStack Query.
// Only this entry loads them.

/** One for the whole application: it has one socket and one session. */
export function createChats<T extends ChatTypes>(host: ChatsHost<T>) {
  const drafts = createDrafts(host);
  const store = createRoomStore(host, drafts);
  const asking = createAsking(host);
  const lists = createLists(host, asking);
  const watch = createRoomWatch<QueryClient>({
    socket: host.socket,
    now: host.now,
    isInFront: host.app.isFocused,
    session: host.session,
    readLists: (client) => {
      host.readAgain(client, [chatsKeys.lists(), chatsKeys.unread()]);
    },
    markLists: (client) => {
      void client.invalidateQueries({ queryKey: chatsKeys.lists(), refetchType: 'none' });
      void client.invalidateQueries({ queryKey: chatsKeys.unread(), refetchType: 'none' });
    },
    askAccess: (client, roomId) => {
      void client.invalidateQueries({ queryKey: roomKeys.access(roomId) });
    },
    loseRoom: store.loseRoom,
    forgetOthers: (client, roomId) => {
      client.removeQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === '/v1/rooms' && queryKey[2] === 'messages' && queryKey[1] !== roomId,
      });
    },
  });
  const sends = createSends(host, store);
  const live = createLive(host, asking, store, sends);
  const reads = createReads(host, store);
  const rooms = createRooms(host, asking, store, live, watch);
  return { drafts, store, asking, lists, watch, sends, reads, rooms };
}

export type Chats<T extends ChatTypes> = ReturnType<typeof createChats<T>>;

export { createDirectSends } from './direct-sends.ts';
export type { DirectHost, DirectSends } from './direct-sends.ts';
export { DRAFT_WRITE_DELAY_MS } from './drafts.ts';
export * from './host.ts';
export type { ChatsOf } from './lists.ts';
export { IDLE_EDGES } from './live.ts';
export type { Edge, Edges, Reader, RoomLive } from './live.ts';
export { READ_EVERY_MS } from './reads.ts';
export { CHANGES_EVERY_MS } from './room.ts';
export type { RoomMessages } from './room.ts';
export type { RoomSends } from './sends.ts';
export { chatsKeys, roomKeys } from './store.ts';
