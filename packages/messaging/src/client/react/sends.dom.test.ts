// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomSend } from '../unsent.ts';
import { chatsKeys, roomKeys } from './index.ts';
import {
  ROOM,
  Refused,
  START,
  busy,
  gate,
  listOf,
  message,
  row,
  step,
  world,
} from './testing/world.ts';
import type { Person, Shared, World } from './testing/world.ts';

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

function written(key: string, more: Partial<RoomSend<Person, Shared>['input']> = {}) {
  const send: RoomSend<Person, Shared> = {
    roomId: ROOM,
    input: { sendKey: key, epoch: 1, body: `words ${key}`, ...more },
    local: { sentAt: START.toISOString(), replyTo: null, shared: null, attachment: null },
  };
  return send;
}

async function open(count = 20) {
  here = world(count);
  const { rooms, sends } = here.chats;
  const { result } = here.draw(() => {
    const access = rooms.useRoomAccess(ROOM, true);
    const room = access.data?.access === 'member' ? access.data.room : null;
    return {
      room,
      ...rooms.useRoomMessages(ROOM, room, true),
      to: sends.useRoomSends(ROOM),
      waiting: sends.useSendsOf(ROOM),
    };
  }, null);
  await step();
  await step();
  const now = () => result.current;
  return {
    now,
    write: async (...sends_: RoomSend<Person, Shared>[]) => {
      act(() => {
        for (const send of sends_) now().to.send(send);
      });
      await step();
    },
    states: () =>
      now().waiting.map(({ send, status, errorCode }) => [send.input.sendKey, status, errorCode]),
  };
}
const keysSent = (): string[] =>
  here.asked('send').map((input) => (input as { sendKey: string }).sendKey);

describe('a message that is written into a room', () => {
  it('stands in the room once it is stored, and the room is read up to it', async () => {
    const { now, write, states } = await open();
    const { ready, open: arrive } = gate();
    here.server.instead.send = ready;
    here.client.setQueryData(chatsKeys.list('all'), listOf([row(ROOM, 9)], null));
    await write(written('k1'));
    expect(states()).toEqual([['k1', 'pending', null]]);
    arrive();
    await step();
    // The lists beside it are read again.
    expect(here.client.getQueryState(chatsKeys.list('all'))?.isInvalidated).toBe(true);
    expect(states()).toEqual([]);
    expect(now().query.data?.messages.at(-1)).toMatchObject({ sendKey: 'k1', position: 21 });
    expect(now().room).toMatchObject({ lastReadPosition: 21, latestPosition: 21 });
    expect(here.app.noted).toEqual(['k1']);
  });

  it('goes one after the other, in the order it was written', async () => {
    const { write, states } = await open();
    const { ready, open: arrive } = gate();
    here.server.instead.send = ready;
    await write(written('k1'), written('k2'), written('k3'));
    expect(keysSent()).toEqual(['k1']);
    expect(states().map(([key]) => key)).toEqual(['k1', 'k2', 'k3']);
    delete here.server.instead.send;
    arrive();
    await step();
    await step();
    await step();
    expect(keysSent()).toEqual(['k1', 'k2', 'k3']);
    expect(here.server.messages.slice(-3).map(({ sendKey }) => sendKey)).toEqual([
      'k1',
      'k2',
      'k3',
    ]);
  });

  it('keeps one key through every try, and stands there once', async () => {
    const { write, states } = await open();
    here.server.instead.send = new Error('no answer');
    await write(written('k1'));
    await step(1_000);
    await step(2_000);
    expect(states()).toEqual([['k1', 'pending', null]]);
    await step(4_000);
    expect(states()).toEqual([['k1', 'error', null]]);
    expect(keysSent()).toEqual(['k1', 'k1', 'k1', 'k1']);
  });

  it('is sent again as the membership is by then, or let go of', async () => {
    const { now, write, states } = await open();
    here.server.instead.send = new Refused('forbidden', 403);
    const before = here.asked('room').length;
    await write(written('k1'), written('k2'));
    await step();
    // Whether one may write is asked again.
    expect(here.asked('room').length).toBeGreaterThan(before);
    expect(states()).toEqual([
      ['k1', 'error', 'forbidden'],
      ['k2', 'error', 'forbidden'],
    ]);
    delete here.server.instead.send;
    act(() => {
      now().to.retry('k1', 2);
      now().to.discard('k2');
    });
    await step();
    expect(here.asked('send').at(-1)).toMatchObject({ sendKey: 'k1', epoch: 2 });
    expect(states()).toEqual([]);
    expect([here.app.noted, here.app.released]).toEqual([['k1'], ['k2']]);
  });

  it('leaves no failed copy behind once it turns out to have arrived', async () => {
    const { now, write, states } = await open();
    here.server.instead.send = new Refused('forbidden', 403);
    await write(written('k1'));
    expect(states()).toHaveLength(1);
    here.server.put(message(21, { own: true, sendKey: 'k1' }));
    await act(() => now().live.catchUp());
    await step();
    expect(states()).toEqual([]);
    expect(here.app.noted).toEqual(['k1']);
  });

  it('is sent once more without the answer that was refused, or whose message is gone', async () => {
    const { now, write } = await open();
    const replyTo = {
      messageId: 'm3',
      position: 3,
      author: null,
      text: 'text 3',
      attachment: null,
    };
    const answer = (key: string): RoomSend<Person, Shared> => {
      const send = written(key, { replyToId: 'm3' });
      return { ...send, local: { ...send.local, replyTo } };
    };
    here.server.instead.send = new Refused('invalid_request', 422, {
      fields: { replyToId: 'not_found' },
    });
    await write(answer('k1'));
    expect(now().waiting[0]?.isReplyRefused).toBe(true);
    here.server.instead.send = new Refused('forbidden', 403);
    await write(answer('k2'));
    expect(now().waiting[1]?.isReplyRefused).toBe(false);
    delete here.server.instead.send;
    const retry = async (key: string): Promise<void> => {
      act(() => {
        now().to.retry(key, 1);
      });
      await step();
      expect(here.asked('send').at(-1)).toEqual({ sendKey: key, epoch: 1, body: `words ${key}` });
    };
    await retry('k1');
    here.server.take('m3');
    await act(() => now().live.catchUp());
    await retry('k2');
  });
});

describe('when a message is tried again', () => {
  it('while the server is busy, for about a minute', async () => {
    const { write, states } = await open();
    here.server.instead.send = busy(5);
    await write(written('k1'));
    for (let times = 0; times < 13; times += 1) await step(5_000);
    expect(states()).toEqual([['k1', 'pending', null]]);
    expect(keysSent()).toHaveLength(14);
    delete here.server.instead.send;
    await step(5_000);
    expect(states()).toEqual([]);
  });

  it('not while offline, nor after a refusal that a wait does not change', () => {
    here = world();
    const { roomSendRetry } = here.chats.sends;
    const lost = new Error('no answer');
    expect([0, 1, 2, 3].map((failures) => roomSendRetry(failures, lost))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    here.app.isOnline = false;
    expect(roomSendRetry(0, lost)).toBe(false);
    here.app.isOnline = true;
    expect(roomSendRetry(0, new Refused('internal', 500))).toBe(true);
    expect(roomSendRetry(0, new Refused('rate_limited', 429, { retryAfterSeconds: 9 }))).toBe(true);
    expect(roomSendRetry(0, new Refused('rate_limited', 429, { retryAfterSeconds: 11 }))).toBe(
      false,
    );
    for (const code of ['room_paused', 'slow_mode', 'daily_limit_reached']) {
      expect(roomSendRetry(0, new Refused(code, 429)), code).toBe(false);
    }
    expect(roomSendRetry(0, new Refused('forbidden', 403))).toBe(false);
    expect(roomSendRetry(0, here.host.errors.sessionOver())).toBe(false);
  });

  it('never in the session of the next person', async () => {
    const { write } = await open();
    here.server.instead.send = new Error('no answer');
    await write(written('k1'));
    expect(keysSent()).toEqual(['k1']);
    delete here.server.instead.send;
    here.app.endSession();
    await step(1_000);
    await step(10_000);
    expect(keysSent()).toEqual(['k1']);
    expect(here.app.released).toEqual(['k1']);
    expect(here.server.messages).toHaveLength(20);
  });
});

describe('what is typed and not sent', () => {
  const typing = () => {
    here = world();
    const hook = here.draw(({ id }: { id: string }) => here.chats.drafts.useDraftWriter(id), {
      id: ROOM,
    });
    return {
      ...hook,
      type: (text: string) => {
        hook.result.current.onDraftChange(text);
      },
    };
  };

  it('is kept half a second after the last key, and as the chat closes', async () => {
    const { result, type, unmount } = typing();
    type('half');
    await step(400);
    type('half a sentence');
    await step(400);
    expect(here.app.drafts.size).toBe(0);
    // A bar that is drawn anew has it all the same.
    expect(result.current.readDraft()).toBe('half a sentence');
    await step(100);
    expect(here.app.drafts.get(ROOM)).toBe('half a sentence');
    type('half a sentence more');
    unmount();
    expect(here.app.drafts.get(ROOM)).toBe('half a sentence more');
  });

  it('is not kept once it was sent, nor for the next person', async () => {
    const { result, type } = typing();
    type('words');
    here.chats.drafts.drop(ROOM);
    await step(500);
    expect(here.app.drafts.size).toBe(0);
    type('words of the last person');
    here.app.endSession();
    expect(result.current.readDraft()).toBe('');
    await step(500);
    expect(here.app.drafts.size).toBe(0);
  });
});

it('what is on its way belongs to its own room', async () => {
  const { write, now } = await open();
  here.server.instead.send = new Refused('forbidden', 403);
  await write({ ...written('k1'), roomId: 'another' });
  expect(now().waiting).toEqual([]);
  expect(here.client.getQueryData(roomKeys.messages('another'))).toBeUndefined();
});
