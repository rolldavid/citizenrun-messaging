// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROOM_REPLY_PREVIEW_MAX } from '../../rooms/limits.ts';
import type { ChatsList } from '../chats-list.ts';
import type { ChatRow } from '../shapes.ts';
import { chatsKeys, roomKeys } from './index.ts';
import type { RoomFacts } from './host.ts';
import {
  START,
  ROOM,
  Refused,
  busy,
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

/** A room on screen: what the server says of it, and its messages. */
async function open(count = 40, more: Partial<RoomFacts> = {}, isOpen = true) {
  here = world(count, more);
  return draw(isOpen);
}
async function draw(isOpen = true) {
  const { useRoomAccess, useRoomMessages } = here.chats.rooms;
  const hook = here.draw(
    (props: { isOpen: boolean }) => {
      const access = useRoomAccess(ROOM, true);
      const room = access.data?.access === 'member' ? access.data.room : null;
      return { access, ...useRoomMessages(ROOM, room, props.isOpen) };
    },
    { isOpen },
  );
  // The room, then its messages.
  await step();
  await step();
  const now = () => hook.result.current;
  return {
    ...hook,
    now,
    places: () => (now().query.data?.messages ?? []).map(({ position }) => position),
    textAt: (place: number) =>
      now().query.data?.messages.find(({ position }) => position === place)?.body,
    live: async (what: 'older' | 'newer') => {
      act(() => {
        now().live[what]();
      });
      await step();
    },
  };
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, at) => from + at);

describe('a room as it opens', () => {
  it('begins at its end where nothing is new', async () => {
    const { places, now } = await open(40);
    expect(places()).toEqual(range(21, 40));
    expect(now().newFrom).toBeNull();
    expect(here.asked('messages')).toEqual(['newest']);
  });

  it('begins at the first message that is new', async () => {
    const { places, now } = await open(40, { lastReadPosition: 12 });
    expect(places()).toEqual(range(3, 22));
    expect(now().newFrom).toBe(12);
    expect(here.asked('messages')).toEqual([{ around: 12 }]);
  });

  it('begins afresh where its row in the list says that something is new', async () => {
    here = world(40);
    here.client.setQueryData(chatsKeys.list('all'), listOf([row(ROOM, 9)], null));
    here.client.setQueryData(roomKeys.messages(ROOM), {
      messages: [message(1)],
      pending: [],
      hasBefore: false,
      hasAfter: false,
      revision: 1,
      arrived: [],
    });
    const { places } = await draw();
    expect(places()).toEqual(range(31, 40));
  });

  it('asks for no message of a room that one is not in', async () => {
    here = world(40);
    here.server.member = false;
    const { now } = await draw();
    expect(now().access.data).toEqual({ access: 'none' });
    expect(here.asked('messages')).toEqual([]);
  });

  it('goes on loading until it is its turn, where many ask at once', async () => {
    here = world(40);
    here.server.instead.messages = busy(2);
    const { now, places } = await draw();
    expect(now().query.status).toBe('pending');
    delete here.server.instead.messages;
    await step(2_000);
    expect(places()).toEqual(range(21, 40));
  });

  it('keeps its end alone once it is left', async () => {
    const { live, unmount } = await open(90);
    for (let times = 0; times < 4; times += 1) await live('older');
    unmount();
    const kept = here.client.getQueryData<{ messages: unknown[]; hasBefore: boolean }>(
      roomKeys.messages(ROOM),
    );
    expect([kept?.messages.length, kept?.hasBefore]).toEqual([60, true]);
  });
});

describe('a room as it is read', () => {
  it('reads on in both directions, each page once', async () => {
    const { places, live, now } = await open(60, { lastReadPosition: 30 });
    expect(places()).toEqual(range(21, 40));
    act(() => {
      now().live.older();
      now().live.older();
    });
    expect(now().edges).toEqual({ older: 'loading', newer: 'idle' });
    await step();
    await live('newer');
    expect(places()).toEqual(range(1, 60));
    expect(now().edges).toEqual({ older: 'idle', newer: 'idle' });
    // Nothing is left at either end.
    await live('older');
    await live('newer');
    expect(here.asked('messages')).toEqual([{ around: 30 }, { before: 21 }, { after: 40 }]);
  });

  it('says that an older page did not come, and asks again', async () => {
    const { places, live, now } = await open(40);
    here.server.instead.messages = new Refused('internal', 500);
    await live('older');
    expect(now().edges.older).toBe('error');
    delete here.server.instead.messages;
    await live('older');
    expect([now().edges.older, places().length]).toEqual(['idle', 40]);
  });

  it('never takes in a page from before a message was taken back', async () => {
    const { textAt, live, now } = await open(40);
    const { ready, open: arrive } = gate();
    here.server.instead.messages = ready;
    await live('older');
    // While the page is on its way a message of it is taken back, and the room hears of that.
    here.server.put(message(15, { status: 'removed', body: null }));
    await act(() => now().live.catchUp());
    delete here.server.instead.messages;
    arrive();
    await step();
    expect(textAt(15)).toBeUndefined();
    await step(1_000);
    expect(textAt(15)).toBeNull();
  });

  it('leads to a place that is not held, and back to the newest', async () => {
    const { places, now } = await open(90);
    await act(() => now().live.goTo(10));
    expect(places()).toEqual(range(1, 20));
    await act(() => now().live.goTo(null));
    expect(places()).toEqual(range(71, 90));
  });

  it('a second way through the room takes over the first', async () => {
    const { places, now } = await open(90);
    const { ready, open: arrive } = gate();
    here.server.instead.messages = ready;
    const first = now().live.goTo(10);
    delete here.server.instead.messages;
    await act(() => now().live.goTo(50));
    arrive();
    await act(() => first);
    await step();
    expect(places()).toEqual(range(41, 60));
  });

  it('asks at once for what was taken back while a part was on its way', async () => {
    const { textAt, places, now } = await open(90);
    const { ready, open: arrive } = gate();
    here.server.instead.messages = ready;
    const going = now().live.goTo(10);
    here.server.put(message(15, { status: 'removed', body: null }));
    await act(() => now().live.catchUp());
    delete here.server.instead.messages;
    arrive();
    await act(() => going);
    await step();
    expect(places()).toEqual(range(1, 20));
    expect(textAt(15)).toBeNull();
  });

  it('and as well while the part on screen was read anew', async () => {
    const { textAt, now } = await open(40);
    const { ready, open: arrive } = gate();
    here.server.instead.messages = ready;
    const reading = now().query.refetch();
    here.server.put(message(35, { status: 'removed', body: null }));
    await act(() => now().live.catchUp());
    delete here.server.instead.messages;
    arrive();
    await act(() => reading);
    await step();
    expect(textAt(35)).toBeNull();
  });

  it('begins anew for who has left it and comes back', async () => {
    const { places, now } = await open(40, { lastReadPosition: 12 });
    expect(now().newFrom).toBe(12);
    here.server.member = false;
    await act(() => now().access.refetch());
    await step();
    here.server.member = true;
    here.server.room = { ...here.server.room, epoch: 2, lastReadPosition: 40 };
    here.client.removeQueries({ queryKey: roomKeys.messages(ROOM) });
    await act(() => now().access.refetch());
    await step();
    expect(now().newFrom).toBeNull();
    expect(places().at(-1)).toBe(40);
  });
});

describe('what changes in an open room', () => {
  it('is heard of every ten seconds, and no page is read again', async () => {
    const { places, now } = await open(40);
    here.server.put(message(41));
    await step(10_000);
    expect(places().at(-1)).toBe(41);
    expect(now().query.data?.arrived).toEqual(['m41']);
    here.server.take('m41');
    await step(10_000);
    expect(places().at(-1)).toBe(40);
    expect(here.asked('messages')).toHaveLength(1);
  });

  it('writes its last words into its row of the list', async () => {
    const { now } = await open(40);
    here.client.setQueryData(chatsKeys.list('all'), listOf([row('a', 59), row(ROOM, 9)], null));
    here.server.put(
      message(41, { body: `  two\n lines ${'x'.repeat(200)}`, sentAt: START.toISOString() }),
    );
    await act(() => now().live.catchUp());
    const list = here.client.getQueryData<ChatsList<ChatRow>>(chatsKeys.list('all'));
    const [first] = list?.threads ?? [];
    expect([first?.id, first?.activityAt]).toEqual([ROOM, START.toISOString()]);
    expect(first?.preview).toMatchObject({ author: 'Morgan', own: false, attachment: null });
    expect(first?.preview?.text).toBe(` two lines ${'x'.repeat(ROOM_REPLY_PREVIEW_MAX - 11)}`);
  });

  it('asks nothing while another screen is in front, and at once on the way back', async () => {
    const { rerender, places } = await open(40);
    rerender({ isOpen: false });
    here.server.put(message(41));
    const before = here.asked('changes').length;
    await step(50_000);
    expect(here.asked('changes')).toHaveLength(before);
    rerender({ isOpen: true });
    await step();
    expect(places().at(-1)).toBe(41);
  });

  it('reads the part around the reader anew where too much has happened', async () => {
    const { places, now } = await open(90);
    await act(() => now().live.goTo(30));
    now().live.setReader({ atEnd: false, position: 30 });
    here.server.forget();
    await act(() => now().live.catchUp());
    expect(here.asked('messages').at(-1)).toEqual({ around: 30 });
    expect(places()).toEqual(range(21, 40));
    expect(here.asked('room').length).toBeGreaterThan(1);
  });

  it('waits as long as the server names before it asks again', async () => {
    const { now } = await open(40);
    const asked = (): number => here.asked('changes').length;
    here.server.instead.changes = new Refused('rate_limited', 429, { retryAfterSeconds: 45 });
    await act(() => now().live.catchUp());
    delete here.server.instead.changes;
    const before = asked();
    // Also where the network comes back meanwhile: the server has asked for it.
    act(() => {
      here.app.comeBack();
    });
    await step(44_000);
    expect(asked()).toBe(before);
    await step(1_000);
    expect(asked()).toBe(before + 1);
  });

  it('asks more and more seldom while nothing comes of it, and at once as the network is back', async () => {
    const { now } = await open(40);
    here.server.instead.changes = new Error('no answer');
    const start = here.asked('changes').length;
    await act(() => now().live.catchUp());
    await step(120_000);
    // After 0, 7.5, 22.5, 52.5 and 112.5 seconds: three quarters of 10, 20, 40 and 80 seconds.
    expect(here.asked('changes').length - start).toBe(5);
    const before = here.asked('changes').length;
    delete here.server.instead.changes;
    here.server.put(message(41));
    act(() => {
      here.app.comeBack();
    });
    await step();
    expect(here.asked('changes')).toHaveLength(before + 1);
  });

  it('asks one question at a time, and once more for all that was said meanwhile', async () => {
    const { now, places } = await open(40);
    const before = here.asked('changes').length;
    const { ready, open: arrive } = gate();
    here.server.instead.changes = ready;
    act(() => {
      for (let times = 0; times < 5; times += 1) void now().live.catchUp();
    });
    await step();
    expect(here.asked('changes')).toHaveLength(before + 1);
    here.server.put(message(41));
    delete here.server.instead.changes;
    arrive();
    await step();
    expect(here.asked('changes')).toHaveLength(before + 2);
    expect(places().at(-1)).toBe(41);
  });

  it('asks nothing in the background after a question that failed there', async () => {
    const { now } = await open(40);
    here.server.instead.changes = new Error('no answer');
    await act(() => now().live.catchUp());
    // Something told it to look, and it waits for the end of its pause.
    await act(() => now().live.catchUp());
    here.app.isFocused = false;
    const before = here.asked('changes').length;
    await step(300_000);
    expect(here.asked('changes')).toHaveLength(before);
  });

  it('asks nothing more once it is not in front, though it was waiting to', async () => {
    const { now, rerender } = await open(40);
    here.server.instead.changes = new Error('no answer');
    await act(() => now().live.catchUp());
    await act(() => now().live.catchUp());
    rerender({ isOpen: false });
    const before = here.asked('changes').length;
    await step(300_000);
    expect(here.asked('changes')).toHaveLength(before);
  });

  it('is told by the socket while the room is in front, and then the room asks nothing of itself', async () => {
    here = world(40);
    here.app.isSocketOpen = true;
    const { rerender, places } = await draw();
    expect(here.app.sent.at(-1)).toMatchObject({ type: 'watch', roomId: ROOM });
    const tell = (frame: object): void => {
      act(() => {
        here.app.reader?.frame({ roomId: ROOM, spreadMs: 0, revision: 100, ...frame });
      });
    };
    tell({ type: 'watching', seq: here.app.sent.at(-1)?.seq });
    await step();
    const before = here.asked('changes').length;
    await step(50_000);
    expect(here.asked('changes')).toHaveLength(before);
    here.server.put(message(41));
    tell({ type: 'room', revision: 101 });
    await step();
    expect(places().at(-1)).toBe(41);
    // A word that was lost is found out by the room's settings, which are read each minute.
    here.server.put(message(42));
    await step(61_000);
    expect(places().at(-1)).toBe(42);
    rerender({ isOpen: false });
    await step(1_000);
    expect(here.app.reader).toBeNull();
  });

  it('keeps nothing of a room that is closed to the person', async () => {
    const { now } = await open(40);
    here.client.setQueryData(chatsKeys.list('all'), listOf([row('a', 9), row(ROOM, 8)], null));
    here.client.setQueryData(['/v1/rooms', ROOM, 'members'], ['somebody']);
    here.app.drafts.set(ROOM, 'half a sentence');
    here.server.member = false;
    await act(() => now().live.catchUp());
    await step();
    expect(here.client.getQueryData(roomKeys.messages(ROOM))).toBeUndefined();
    expect(here.client.getQueryData(['/v1/rooms', ROOM, 'members'])).toBeUndefined();
    const list = here.client.getQueryData<ChatsList<ChatRow>>(chatsKeys.list('all'));
    expect(list?.threads.map(({ id }) => id)).toEqual(['a']);
    expect(here.app.drafts.size).toBe(0);
    expect(here.app.lost).toBe(1);
    expect(now().access.data).toEqual({ access: 'none' });
  });

  it('takes nothing from the next person when the last one was put out of it', async () => {
    const { now } = await open(40);
    const { ready, open: arrive } = gate();
    here.server.member = false;
    here.server.instead.changes = ready;
    const asked = now().live.catchUp();
    here.app.endSession();
    arrive();
    await act(() => asked);
    await step();
    expect(here.app.lost).toBe(0);
    expect(here.client.getQueryData(roomKeys.messages(ROOM))).toBeDefined();
  });

  it('changes nothing for the next person on the device', async () => {
    const { now } = await open(40);
    const { ready, open: arrive } = gate();
    here.server.put(message(41));
    here.server.instead.changes = ready;
    const asked = now().live.catchUp();
    here.app.endSession();
    arrive();
    await act(() => asked);
    const held = here.client.getQueryData<{ messages: unknown[] }>(roomKeys.messages(ROOM));
    expect(held?.messages).toHaveLength(20);
  });
});
