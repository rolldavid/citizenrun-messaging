import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient, UseQueryResult } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import type { ChatsUnread } from '../../schemas/chats.ts';
import { firstPage, onlyKind, withHead, withTail } from '../chats-list.ts';
import type { ChatsList } from '../chats-list.ts';
import type { ChatRow } from '../shapes.ts';
import type { ChatTypes, ChatsFilter, ChatsHost } from './host.ts';
import { chatsKeys } from './store.ts';

const SECOND_MS = 1_000;
/** A pause the server asks for, where it names no time. */
const PAUSE_MS = 5_000;
/** Each app asks at a time of its own: up to a fifth sooner or later than it was told. */
const SPREAD = 0.2;
/** A page that opens within this time of the last count does not ask, unless something has come. */
const COUNTS_FRESH_MS = 5_000;

type AskState = {
  data: { refreshSeconds: number } | undefined;
  error: unknown;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
};

export type ChatsOf<Row extends ChatRow> = {
  query: UseQueryResult<ChatsList<Row>>;
  /** The next older rows: on their way, failed, or not asked for. */
  more: 'idle' | 'loading' | 'error';
  loadMore: () => void;
};

export type Asking = ReturnType<typeof createAsking>;

/** When something is asked again that the server is asked for regularly. */
export function createAsking(host: Pick<ChatsHost<ChatTypes>, 'errors' | 'now'>) {
  const { refusalOf } = host.errors;

  /** How long a refusal still asks to wait: a limit, or a server that names a time to come back. */
  function pauseLeft(error: unknown, at: number, now: number): number {
    const refusal = refusalOf(error);
    if (refusal === null) return 0;
    const named = refusal.retryAfterSeconds;
    const wait = named === null ? (refusal.status === 429 ? PAUSE_MS : 0) : named * SECOND_MS;
    return refusal.status === 429 || refusal.status === 503 ? Math.max(0, at + wait - now) : 0;
  }

  /** When to ask again: as often as the server said last, spread, or when its pause is over. */
  function askAgainAfter(
    { data, error, dataUpdatedAt, errorUpdatedAt }: AskState,
    fallbackSeconds = 60,
  ): number {
    const pause = pauseLeft(error, errorUpdatedAt, errorUpdatedAt);
    if (pause > 0) return pause;
    // The time of the last answer stands for chance: the same between two answers, or the wait would
    // begin anew each time it is asked for.
    const chance = ((dataUpdatedAt % SECOND_MS) / SECOND_MS) * 2 - 1;
    return (data?.refreshSeconds ?? fallbackSeconds) * SECOND_MS * (1 + SPREAD * chance);
  }

  /** Focus, a mount and a reconnect ask nothing while the server wants a pause. */
  function notPaused({ state }: { state: Pick<AskState, 'error' | 'errorUpdatedAt'> }): boolean {
    const { error, errorUpdatedAt } = state;
    return pauseLeft(error, errorUpdatedAt, host.now()) === 0;
  }

  const ASK_RULES = {
    refetchOnMount: notPaused,
    refetchOnReconnect: notPaused,
    refetchOnWindowFocus: notPaused,
    // A pause is waited for; everything else is tried again as everywhere.
    retry: (count: number, error: Error): boolean =>
      count < 2 &&
      pauseLeft(error, 0, 0) === 0 &&
      (refusalOf(error)?.code ?? 'unavailable') === 'unavailable',
  } as const;

  return { pauseLeft, askAgainAfter, ASK_RULES };
}

export function createLists<T extends ChatTypes>(
  host: Pick<ChatsHost<T>, 'requests' | 'errors' | 'holdPerson'>,
  { askAgainAfter, ASK_RULES }: Asking,
) {
  const { requests } = host;
  const { refusalOf } = host.errors;

  /** What the newest list said of groups and discussions; true until one was read. */
  function joinsOpenIn(client: QueryClient): boolean {
    const lists = client
      .getQueryCache()
      .findAll({ queryKey: chatsKeys.lists() })
      .filter(({ state }) => state.data !== undefined)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
    return (lists[0]?.state.data as ChatsList<T['row']> | undefined)?.joinsOpen ?? true;
  }

  /**
   * The chats of a filter, newest first. Reading it again reads the first page alone, however far down
   * the person is; older pages are read once, when they are scrolled to. A filter that is opened for
   * the first time begins with what All knows.
   */
  function useChats(filter: ChatsFilter, options: { enabled?: boolean } = {}): ChatsOf<T['row']> {
    const client = useQueryClient();
    const queryKey = chatsKeys.list(filter);
    const query = useQuery<ChatsList<T['row']>>({
      queryKey,
      queryFn: async ({ signal }) => {
        const page = await requests.chats(filter, null, signal);
        return withHead(client.getQueryData<ChatsList<T['row']>>(chatsKeys.list(filter)), page);
      },
      placeholderData: () => {
        const all = client.getQueryData<ChatsList<T['row']>>(chatsKeys.list('all'));
        return filter === 'all' || all === undefined ? undefined : onlyKind(all, filter);
      },
      refetchInterval: ({ state }) => askAgainAfter(state),
      enabled: options.enabled ?? true,
      ...ASK_RULES,
    });

    // Of the filter it was asked for: another filter has older rows of its own.
    const [asked, setAsked] = useState<{ filter: ChatsFilter; state: 'loading' | 'error' } | null>(
      null,
    );
    const busy = useRef<ChatsFilter | null>(null);
    const loadMore = useCallback((): void => {
      const key = chatsKeys.list(filter);
      const cursor = client.getQueryData<ChatsList<T['row']>>(key)?.nextCursor ?? null;
      if (cursor === null || busy.current === filter) return;
      const isLive = host.holdPerson(client);
      busy.current = filter;
      setAsked({ filter, state: 'loading' });
      const over = (state: 'error' | null): void => {
        if (busy.current === filter) busy.current = null;
        setAsked((now) =>
          now?.filter === filter ? (state === null ? null : { filter, state }) : now,
        );
      };
      requests.chats(filter, cursor).then(
        (page) => {
          if (isLive()) {
            client.setQueryData<ChatsList<T['row']>>(key, (list) =>
              list === undefined ? list : withTail(list, page, cursor),
            );
            if (page.headChanged) void client.invalidateQueries({ queryKey: key, exact: true });
          }
          over(null);
        },
        (error: unknown) => {
          // A place in a list that the server no longer knows: the list begins anew.
          if (isLive() && refusalOf(error)?.code === 'invalid_cursor') {
            requests.chats(filter, null).then(
              (page) => {
                if (isLive()) client.setQueryData<ChatsList<T['row']>>(key, firstPage(page));
                over(null);
              },
              () => {
                over('error');
              },
            );
            return;
          }
          over('error');
        },
      );
    }, [client, filter]);

    return { query, more: asked?.filter === filter ? asked.state : 'idle', loadMore };
  }

  /** The counts of the filters, of the menu's badge and of what waits for an answer. */
  function useChatsUnread(
    options: { enabled?: boolean } = {},
    client?: QueryClient,
  ): ChatsUnread | null {
    const query = useQuery<ChatsUnread>(
      {
        queryKey: chatsKeys.unread(),
        queryFn: ({ signal }) => requests.unread(signal),
        staleTime: COUNTS_FRESH_MS,
        refetchInterval: ({ state }) => askAgainAfter(state),
        enabled: options.enabled ?? true,
        ...ASK_RULES,
      },
      client,
    );
    return query.data ?? null;
  }

  return { joinsOpenIn, useChats, useChatsUnread };
}
