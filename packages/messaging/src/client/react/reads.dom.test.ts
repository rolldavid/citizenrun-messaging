// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatsUnread } from '../../schemas/chats.ts';
import type { ChatsList } from '../chats-list.ts';
import type { ChatRow } from '../shapes.ts';
import { chatsKeys, roomKeys } from './index.ts';
import type { RoomFacts } from './host.ts';
import {
  ROOM,
  Refused,
  START,
  countOf,
  gate,
  listOf,
  message,
  row,
  step,
  world,
} from './testing/world.ts';
import type { World } from './testing/world.ts';

let here: World;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  cleanup();
  here.client.clear();
  vi.useRealTimers();
});

/** A room on screen beside the number on Chats, which begins at three. */
async function reading(more: Partial<RoomFacts> = {}) {
  here = world(40, { lastReadPosition: 2, latestPosition: 5, ...more });
  here.client.setQueryData(chatsKeys.list('all'), listOf([row(ROOM, 9)], null));
  here.client.setQueryData(roomKeys.access(ROOM), { access: 'member', room: here.server.room });
  const hook = here.draw(
    ({ room }: { room: RoomFacts }) => ({
      count: here.chats.lists.useChatsUnread()?.threads ?? 0,
      read: here.chats.reads.useRoomRead(room),
    }),
    { room: here.server.room },
  );
  await step();
  expect(hook.result.current.count).toBe(3);
  return {
    ...hook,
    count: () => hook.result.current.count,
    change: (next: Partial<RoomFacts>) => {
      here.server.room = { ...here.server.room, ...next };
      hook.rerender({ room: here.server.room });
    },
    see: async (position: number) => {
      act(() => {
        hook.result.current.read.seen(position);
      });
      await step();
    },
  };
}
const told = (): unknown[] => here.asked('read');
const isUnread = (): boolean | undefined =>
  here.client.getQueryData<ChatsList<ChatRow>>(chatsKeys.list('all'))?.threads[0]?.unread;
const held = () =>
  here.client.getQueryData<{ room: RoomFacts }>(roomKeys.access(ROOM))?.room.lastReadPosition;
const holdWindow = (messages: ReturnType<typeof message>[]): void => {
  here.client.setQueryData(roomKeys.messages(ROOM), {
    messages,
    pending: [],
    hasBefore: false,
    hasAfter: false,
    revision: 1,
    arrived: [],
  });
};

describe('how far a room was read', () => {
  it('is told at once, then every ten seconds, and what is left as it closes', async () => {
    const { see, unmount } = await reading();
    await see(3);
    expect(told()).toEqual([3]);
    await see(4);
    await see(5);
    await step(9_000);
    expect(told()).toEqual([3]);
    await step(1_000);
    expect(told()).toEqual([3, 5]);
    await see(4);
    await step(10_000);
    expect(told()).toEqual([3, 5]);
    await see(6);
    await see(7);
    expect(told()).toEqual([3, 5, 6]);
    unmount();
    expect(told()).toEqual([3, 5, 6, 7]);
  });

  it('marks this device at once, and goes back where the server did not hear of it', async () => {
    const { see, change } = await reading();
    here.server.instead.read = new Refused('internal', 500);
    await see(5);
    expect([held(), isUnread()]).toEqual([2, true]);
    const { ready, open } = gate();
    here.server.instead.read = ready;
    // Three quarters of ten seconds after the try that failed.
    await step(7_500);
    expect(told()).toEqual([5, 5]);
    expect(held()).toBe(5);
    open();
    await step();
    expect([held(), isUnread()]).toEqual([5, false]);
    change({ lastReadPosition: 5 });
  });

  it('is told again after pauses that grow, and at once as the network is back', async () => {
    const { see } = await reading();
    here.server.instead.read = new Error('no answer');
    await see(5);
    await step(7_500 + 15_000 + 30_000);
    expect(told()).toHaveLength(4);
    delete here.server.instead.read;
    act(() => {
      here.app.comeBack();
    });
    await step(10_000);
    expect(told()).toHaveLength(5);
    await step(300_000);
    expect(told()).toHaveLength(5);
  });

  it('waits out its pause also when more is read meanwhile', async () => {
    const { see } = await reading({ latestPosition: 9 });
    here.server.instead.read = new Error('no answer');
    await see(5);
    await step(7_500);
    expect(told()).toEqual([5, 5]);
    // The second pause is fifteen seconds.
    await step(12_000);
    await see(6);
    expect(told()).toEqual([5, 5]);
    await step(3_000);
    expect(told()).toEqual([5, 5, 6]);
  });

  it('is not told again once the room was left, nor in the background', async () => {
    const { see, unmount } = await reading();
    here.server.instead.read = new Error('no answer');
    await see(5);
    here.app.isFocused = false;
    await step(300_000);
    expect(told()).toHaveLength(1);
    unmount();
    await step();
    const before = told().length;
    here.app.isFocused = true;
    await step(300_000);
    expect(told()).toHaveLength(before);
  });

  it('is never told in the session of the next person', async () => {
    const { see, unmount } = await reading();
    await see(3);
    await see(5);
    here.app.endSession();
    unmount();
    await step(20_000);
    expect(told()).toEqual([3]);
  });
});

describe('the number on Chats while a room is read', () => {
  it('is taken off here, and the server is not asked however much is read', async () => {
    const { see, change, count } = await reading();
    for (let position = 5; position < 15; position += 1) {
      change({ latestPosition: position });
      await see(position);
      await step(10_000);
    }
    expect(told()).toHaveLength(10);
    expect(here.asked('unread')).toHaveLength(1);
    // It is one chat, however much of it was read.
    expect(count()).toBe(2);
  });

  it('is what the server counts at the next regular reading', async () => {
    const { see, count } = await reading();
    await see(5);
    expect(count()).toBe(2);
    await step(300_000 * 1.2);
    expect(here.asked('unread')).toHaveLength(2);
    expect(count()).toBe(3);
  });

  it('stays for a message that came after the count', async () => {
    const { see, count } = await reading({ lastReadPosition: 4 });
    const came = new Date(Date.now() + 5_000).toISOString();
    holdWindow([message(4), message(5, { sentAt: came })]);
    await see(5);
    expect(told()).toHaveLength(1);
    expect(count()).toBe(3);
  });

  it('goes down once for what waited, though it is read in parts', async () => {
    const { see, change, count } = await reading({ latestPosition: 6 });
    const came = new Date(Date.now() + 5_000).toISOString();
    holdWindow([message(3), message(4), message(5), message(6, { sentAt: came })]);
    await see(4);
    expect(count()).toBe(3);
    change({ lastReadPosition: 4 });
    await see(6);
    expect(count()).toBe(2);
  });

  it('is put back while the server has not heard of it, and goes down once it has', async () => {
    const { see, count } = await reading();
    here.server.instead.read = new Refused('internal', 500);
    await see(5);
    expect(count()).toBe(3);
    delete here.server.instead.read;
    await step(7_500);
    expect(told()).toHaveLength(2);
    expect(count()).toBe(2);
    expect(here.asked('unread')).toHaveLength(1);
  });

  it('is not touched for the next person here', async () => {
    const { see } = await reading();
    const { ready, open } = gate();
    here.server.instead.read = ready;
    await see(5);
    here.app.endSession();
    here.client.setQueryData<ChatsUnread>(chatsKeys.unread(), countOf(7));
    open();
    await step(50);
    expect(here.client.getQueryData<ChatsUnread>(chatsKeys.unread())?.threads).toBe(7);
  });

  it('never counts a muted room, and never goes under none', async () => {
    const { see, change, count } = await reading({ muted: true });
    await see(5);
    expect(count()).toBe(3);
    act(() => {
      here.client.setQueryData<ChatsUnread>(chatsKeys.unread(), countOf(0));
    });
    change({ muted: false, latestPosition: 9 });
    await see(9);
    expect(here.client.getQueryData(chatsKeys.unread())).toEqual(countOf(0));
    expect(count()).toBe(0);
  });
});
