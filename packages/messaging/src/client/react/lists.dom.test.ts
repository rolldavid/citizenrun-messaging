// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatsFilter } from './host.ts';
import { Refused, START, busy, gate, listOf, row, step, world } from './testing/world.ts';
import type { World } from './testing/world.ts';

let here: World;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  here = world();
  here.server.lists = {
    'all:': listOf([row('a', 9), row('b', 8, { kind: 'group' })], 'two'),
    'all:two': listOf([row('c', 7), row('d', 6, { kind: 'dm' })], null),
  };
});
afterEach(() => {
  cleanup();
  here.client.clear();
  vi.useRealTimers();
});

async function draw(filter: ChatsFilter = 'all') {
  const hook = here.draw(
    ({ filter: shown }: { filter: ChatsFilter }) => here.chats.lists.useChats(shown),
    { filter },
  );
  await step();
  const ids = (): string[] => (hook.result.current.query.data?.threads ?? []).map(({ id }) => id);
  const loadMore = async (): Promise<void> => {
    act(() => {
      hook.result.current.loadMore();
    });
    await step();
  };
  return { ...hook, ids, loadMore, more: () => hook.result.current.more };
}

describe('the list of chats', () => {
  it('reads older rows once, and reading it again reads the first page alone and keeps them', async () => {
    const { result, ids, loadMore, more } = await draw();
    expect(ids()).toEqual(['a', 'b']);
    act(() => {
      // Two calls of one reach of the end are one question.
      result.current.loadMore();
      result.current.loadMore();
    });
    expect(more()).toBe('loading');
    await step();
    expect([ids(), more()]).toEqual([['a', 'b', 'c', 'd'], 'idle']);
    await loadMore();
    expect(here.asked('chats')).toEqual(['all:', 'all:two']);

    here.server.lists['all:'] = listOf([row('c', 40), row('a', 9)], 'later');
    await act(() => result.current.query.refetch());
    await step();
    expect(ids()).toEqual(['c', 'a', 'b', 'd']);
    expect(here.asked('chats')).toEqual(['all:', 'all:two', 'all:']);

    const { changeChat, dropChat } = here.chats.store;
    act(() => {
      changeChat(here.client, 'discussion', 'a', { unread: false });
      dropChat(here.client, 'group', 'b');
    });
    await step();
    expect(ids()).toEqual(['c', 'a', 'd']);
    expect(result.current.query.data?.threads.map(({ unread }) => unread)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('a filter begins with the rows that All knows, and says loading where it knows none', async () => {
    const { result, rerender, ids } = await draw();
    here.server.lists['group:'] = listOf(
      [row('b', 8, { kind: 'group' }), row('e', 2, { kind: 'group' })],
      null,
    );
    here.server.lists['dm:'] = listOf([], null);
    rerender({ filter: 'group' });
    expect(ids()).toEqual(['b']);
    await step();
    expect(ids()).toEqual(['b', 'e']);
    rerender({ filter: 'dm' });
    expect(result.current.query.data).toBeUndefined();
    await step();
    expect(result.current.query.data?.threads).toEqual([]);
  });

  it('asks again for older rows that failed, and begins anew where its place is no more', async () => {
    const { ids, loadMore, more } = await draw();
    const good = here.server.lists['all:two'] ?? listOf([], null);
    here.server.lists['all:two'] = new Refused('internal', 500);
    await loadMore();
    expect([more(), ids()]).toEqual(['error', ['a', 'b']]);
    here.server.lists['all:two'] = new Refused('invalid_cursor', 400);
    here.server.lists['all:'] = listOf([row('f', 50)], 'two');
    await loadMore();
    expect(ids()).toEqual(['f']);
    here.server.lists['all:two'] = good;
    await loadMore();
    expect(ids()).toEqual(['f', 'c', 'd']);
  });

  it('reads its first page again where that has changed meanwhile', async () => {
    const { loadMore } = await draw();
    here.server.lists['all:two'] = listOf([row('c', 7)], null, { headChanged: true });
    await loadMore();
    expect(here.asked('chats')).toEqual(['all:', 'all:two', 'all:']);
  });

  it('an older page that arrives after the person has signed out reaches nobody', async () => {
    const { result, ids, more } = await draw();
    const { ready, open } = gate();
    here.server.instead.chats = ready;
    act(() => {
      result.current.loadMore();
    });
    here.app.endSession();
    open();
    await step();
    expect([more(), ids()]).toEqual(['idle', ['a', 'b']]);
  });

  it('says whether groups and discussions let anybody in, as the newest answer did', async () => {
    const { joinsOpenIn } = here.chats.lists;
    expect(joinsOpenIn(here.client)).toBe(true);
    const { rerender } = await draw();
    here.server.lists['group:'] = listOf([], null, { joinsOpen: false });
    await step(10);
    rerender({ filter: 'group' });
    await step();
    expect(joinsOpenIn(here.client)).toBe(false);
  });
});

describe('when it is asked again', () => {
  const state = { data: { refreshSeconds: 100 }, error: null, dataUpdatedAt: 0, errorUpdatedAt: 0 };

  it('as often as the server says, up to a fifth sooner or later', () => {
    const { askAgainAfter } = here.chats.asking;
    expect(askAgainAfter(state)).toBe(80_000);
    expect(askAgainAfter({ ...state, dataUpdatedAt: 7_500 })).toBe(100_000);
    expect(askAgainAfter({ ...state, dataUpdatedAt: 7_999 })).toBeGreaterThan(119_000);
    expect(askAgainAfter({ ...state, data: undefined })).toBe(48_000);
  });

  it('not before a pause is over that a limit or a full server asks for', () => {
    const { askAgainAfter, pauseLeft } = here.chats.asking;
    expect(askAgainAfter({ ...state, error: busy(7), errorUpdatedAt: 50 })).toBe(7_000);
    expect(pauseLeft(busy(7), 1_000, 3_000)).toBe(5_000);
    expect(pauseLeft(busy(7), 1_000, 9_000)).toBe(0);
    expect(pauseLeft(new Refused('rate_limited', 429), 0, 0)).toBe(5_000);
    expect(pauseLeft(new Refused('internal', 500), 0, 0)).toBe(0);
    expect(pauseLeft(new Error('no answer'), 0, 0)).toBe(0);
  });

  it('a refusal that names no pause is tried twice more only where the server is out of reach', () => {
    const { retry } = here.chats.asking.ASK_RULES;
    expect([retry(0, new Error('no answer')), retry(2, new Error('no answer'))]).toEqual([
      true,
      false,
    ]);
    expect(retry(0, new Refused('unavailable', 503))).toBe(true);
    expect(retry(0, busy(7))).toBe(false);
    expect(retry(0, new Refused('not_found', 404))).toBe(false);
  });

  it('the counts come from one question, and a page that opens right after it asks no other', async () => {
    const draw = () => here.draw(() => here.chats.lists.useChatsUnread(), null);
    const { result } = draw();
    expect(result.current).toBeNull();
    await step();
    expect(result.current).toMatchObject({ threads: 3, discussions: 3 });
    await step(4_900);
    draw();
    await step();
    expect(here.asked('unread')).toHaveLength(1);
    await step(200);
    draw();
    await step();
    expect(here.asked('unread')).toHaveLength(2);
  });
});
