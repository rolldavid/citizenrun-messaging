// @vitest-environment jsdom
import { onlineManager } from '@tanstack/react-query';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSend } from '../unsent.ts';
import { createDirectSends } from './index.ts';
import { Refused, START, busy, gate, step, world } from './testing/world.ts';
import type { Shared, Types, World } from './testing/world.ts';

const CHAT = 'conversation-1';
const idAt = (n: number): string => `01890000-0000-7000-8000-00000000000${String(n)}`;
const noAnswer = new Error('no answer');

type Message = { id: string; body: string | undefined };
type Started = { conversationId: string; message: Message };

let here: World;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  here = world();
});
afterEach(() => {
  cleanup();
  here.client.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

const written = (n: number, more: Partial<LocalSend<Shared>> = {}): LocalSend<Shared> => ({
  conversationId: CHAT,
  recipientId: 'ben',
  input: { id: idAt(n), body: `words ${String(n)}` },
  local: { attachment: null, sharing: null },
  ...more,
});

/** Whoever carries the messages, and a conversation on screen. */
function open(of: { conversationId: string | null; recipientId: string | null }) {
  const carrier = {
    instead: null as Error | Promise<void> | null,
    asked: [] as { to: string; id: string; body: string | undefined }[],
    stored: [] as unknown[],
  };
  const carry = async (to: string, input: LocalSend<Shared>['input']): Promise<Message> => {
    carrier.asked.push({ to, id: input.id, body: input.body });
    if (carrier.instead instanceof Error) throw carrier.instead;
    if (carrier.instead !== null) await carrier.instead;
    return { id: input.id, body: input.body };
  };
  const direct = createDirectSends<Types, Message, Started>({
    ...here.host,
    direct: {
      send: carry,
      start: async (recipientId, input) => ({
        conversationId: CHAT,
        message: await carry(recipientId, input),
      }),
      onSent: (_client, conversationId, message) => {
        carrier.stored.push([conversationId, message.id]);
      },
      onStarted: (_client, answer, send) => {
        carrier.stored.push([answer.conversationId, answer.message.id, send.recipientId]);
      },
    },
  });
  const { result, unmount } = here.draw(
    () => ({
      to: direct.useDirectSends(CHAT),
      first: direct.useFirstSends(),
      waiting: direct.useDirectSendsOf(of),
    }),
    null,
  );
  return {
    ...direct,
    carrier,
    unmount,
    now: () => result.current,
    send: async (...sends: LocalSend<Shared>[]) => {
      act(() => {
        for (const send of sends) result.current.to.send(send);
      });
      await step();
    },
    states: () =>
      result.current.waiting.map(({ variables, status, errorCode }) => [
        variables.input.id,
        status,
        errorCode,
      ]),
  };
}
const both = { conversationId: CHAT, recipientId: 'ben' };

describe('a message between two people', () => {
  it('is drawn from here until it is stored, in the order it was written', async () => {
    const { carrier, send, states } = open(both);
    const { ready, open: arrive } = gate();
    carrier.instead = ready;
    here.app.drafts.set(CHAT, 'words');
    await send(written(2), written(1));
    expect(states()).toEqual([
      [idAt(1), 'pending', null],
      [idAt(2), 'pending', null],
    ]);
    expect([carrier.stored, here.app.drafts.size]).toEqual([[], 1]);
    arrive();
    await step();
    expect(states()).toEqual([]);
    expect(carrier.stored).toEqual([
      [CHAT, idAt(2)],
      [CHAT, idAt(1)],
    ]);
    expect(here.app.noted).toEqual([idAt(2), idAt(1)]);
    expect(here.app.drafts.size).toBe(0);
  });

  it('is stored also where its screen has gone', async () => {
    const { carrier, now, unmount } = open(both);
    act(() => {
      now().to.send(written(1));
    });
    unmount();
    await step();
    expect(carrier.stored).toEqual([[CHAT, idAt(1)]]);
  });

  it('is tried four times under one id, and once more when it is asked for', async () => {
    const { carrier, send, states, now } = open(both);
    carrier.instead = new Refused('unavailable', 503);
    await send(written(1));
    for (const wait of [1_000, 2_000, 4_000, 60_000]) await step(wait);
    expect(carrier.asked).toHaveLength(4);
    expect(states()).toEqual([[idAt(1), 'error', 'unavailable']]);
    carrier.instead = null;
    act(() => {
      now().to.retry(idAt(1));
    });
    await step();
    expect(new Set(carrier.asked.map((each) => JSON.stringify(each))).size).toBe(1);
    expect(carrier.asked).toHaveLength(5);
    expect(states()).toEqual([]);
  });

  it('is dropped with what the device held of it', async () => {
    const { carrier, send, states, now } = open(both);
    carrier.instead = new Refused('upload_invalid', 422);
    await send(written(1), written(2));
    await step(10_000);
    expect(carrier.asked).toHaveLength(2);
    act(() => {
      now().to.discard(idAt(1));
    });
    await step();
    expect(states()).toEqual([[idAt(2), 'error', 'upload_invalid']]);
    expect(here.app.released).toEqual([idAt(1)]);
  });

  it('fails at once without a network, and does not wait for one', async () => {
    const { carrier, send, states } = open(both);
    onlineManager.setOnline(false);
    here.app.isOnline = false;
    carrier.instead = noAnswer;
    await send(written(1));
    await step(10_000);
    expect(carrier.asked).toHaveLength(1);
    expect(states()).toEqual([[idAt(1), 'error', null]]);
  });

  it('is never sent in the session of the next person', async () => {
    const { carrier, send } = open(both);
    carrier.instead = noAnswer;
    await send(written(1));
    here.app.endSession();
    carrier.instead = null;
    await step(1_000);
    await step(20_000);
    expect(carrier.asked).toHaveLength(1);
    expect(carrier.stored).toEqual([]);
    expect(here.app.released).toEqual([idAt(1)]);
  });

  it('may be tried again by who has signed in once more', async () => {
    const { carrier, send, now } = open(both);
    carrier.instead = new Refused('awaiting_reply', 422);
    await send(written(1));
    here.app.session += 1;
    carrier.instead = null;
    act(() => {
      now().to.retry(idAt(1));
    });
    await step();
    expect(carrier.stored).toEqual([[CHAT, idAt(1)]]);
  });
});

describe('the first message to somebody', () => {
  it('begins the conversation, and a retry reaches the same person', async () => {
    const { carrier, now, states } = open({ conversationId: null, recipientId: 'ben' });
    const first = written(1, { conversationId: null });
    carrier.instead = new Refused('forbidden', 403);
    act(() => {
      now().first.send(first);
    });
    await step();
    expect(states()).toEqual([[idAt(1), 'error', 'forbidden']]);
    carrier.instead = null;
    act(() => {
      // One that was sent the other way is not this one's.
      now().to.retry(idAt(1));
      now().first.retry(idAt(1));
    });
    await step();
    expect(carrier.asked.map(({ to }) => to)).toEqual(['ben', 'ben']);
    expect(carrier.stored).toEqual([[CHAT, idAt(1), 'ben']]);
  });

  it('goes nowhere without a recipient', async () => {
    const { carrier, now } = open(both);
    act(() => {
      now().first.send(written(1, { recipientId: null }));
    });
    await step(10_000);
    expect(carrier.asked).toEqual([]);
  });
});

it('what is on its way stands with its own person alone', async () => {
  const { carrier, send, states } = open(both);
  carrier.instead = new Refused('forbidden', 403);
  await send(
    written(1),
    written(2, { conversationId: 'another', recipientId: 'cleo' }),
    written(3, { conversationId: null }),
    written(4, { conversationId: null, recipientId: null }),
  );
  expect(states().map(([id]) => id)).toEqual([idAt(1), idAt(3)]);
  cleanup();
  const none = open({ conversationId: null, recipientId: null });
  expect(none.states()).toEqual([]);
});

describe('when a message is tried again', () => {
  it('after a lost connection, a failing server and a limit, and not while offline', () => {
    const { directSendRetry, directSendWait } = open(both);
    expect([0, 1, 2, 3].map((failures) => directSendRetry(failures, noAnswer))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect([0, 1, 2, 3].map((failures) => directSendWait(failures, noAnswer))).toEqual([
      1_000, 2_000, 4_000, 4_000,
    ]);
    const limit = new Refused('rate_limited', 429, { retryAfterSeconds: 30 });
    expect([directSendRetry(0, limit), directSendWait(0, limit)]).toEqual([true, 30_000]);
    expect([directSendRetry(0, busy(9)), directSendWait(0, busy(9))]).toEqual([true, 1_000]);
    expect(directSendRetry(0, new Refused('forbidden', 403))).toBe(false);
    expect(directSendRetry(0, here.host.errors.sessionOver())).toBe(false);
    here.app.isOnline = false;
    expect(directSendRetry(0, noAnswer)).toBe(false);
  });
});
