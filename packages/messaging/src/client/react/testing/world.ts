import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import type { ChatsUnread } from '../../../schemas/chats.ts';
import type { RoomsReader } from '../../room-watch.ts';
import type { ChatRow, ChatsPage, RoomMessage } from '../../shapes.ts';
import { createChats } from '../index.ts';
import type { ChatsHost, RoomFacts, RoomPart } from '../host.ts';

// A server that keeps one room and an application around the hooks: messages by their place, a revision
// for each change, and the answers of what is asked. Nothing goes over a wire.

export const ROOM = '01890000-0000-7000-8000-0000000071a1';
export const BAD_FRAME = 4400;
export const START = new Date('2026-12-29T12:00:00.000Z');

export type Person = { id: string; name: string };
export type Shared = { type: string };
export type Message = RoomMessage<Person, Shared>;
export type Types = {
  person: Person;
  shared: Shared;
  row: ChatRow;
  room: RoomFacts;
  outside: { access: 'none' };
  code: string;
};
type Page = ChatsPage<ChatRow> & { headChanged: boolean };

export class Refused extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly fields: Record<string, string>;
  constructor(
    code: string,
    status: number,
    more: { retryAfterSeconds?: number; fields?: Record<string, string> } = {},
  ) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = more.retryAfterSeconds ?? null;
    this.fields = more.fields ?? {};
  }
}
class SessionOver extends Error {}

export const busy = (seconds: number): Refused =>
  new Refused('unavailable', 503, { retryAfterSeconds: seconds });

export function message(position: number | null, more: Partial<Message> = {}): Message {
  return {
    id: `m${String(position)}`,
    position,
    sendKey: null,
    author: { id: 'morgan', name: 'Morgan' },
    own: false,
    sentAt: new Date(START.getTime() - 3_600_000 + (position ?? 0) * 1_000).toISOString(),
    status: 'sent',
    body: `text ${String(position)}`,
    replyTo: null,
    attachment: null,
    shared: null,
    canRemove: false,
    ...more,
  };
}

export function row(id: string, minute: number, more: Partial<ChatRow> = {}): ChatRow {
  return {
    kind: 'discussion',
    id,
    title: id,
    activityAt: `2026-12-29T10:${String(minute).padStart(2, '0')}:00.000Z`,
    preview: null,
    unread: true,
    muted: false,
    ...more,
  };
}

export function listOf(threads: ChatRow[], nextCursor: string | null, more: Partial<Page> = {}) {
  const page: Page = {
    threads,
    nextCursor,
    asOf: '2026-12-29T10:30:00.000Z',
    headChanged: false,
    joinsOpen: true,
    addedByFollowsAt: null,
    refreshSeconds: 60,
    ...more,
  };
  return page;
}

export const countOf = (threads: number): ChatsUnread => ({
  dms: 0,
  groups: 0,
  discussions: threads,
  requests: 0,
  invitations: 0,
  threads,
  refreshSeconds: 300,
});

const PAGE = 20;
type Question = 'chats' | 'unread' | 'room' | 'messages' | 'changes' | 'send' | 'read';

export function world(count = 40, more: Partial<RoomFacts> = {}) {
  const changes: { revision: number; id: string; message: Message | null }[] = [];
  let oldest = 0;
  const server = {
    room: {
      id: ROOM,
      kind: 'discussion',
      epoch: 1,
      muted: false,
      lastReadPosition: count,
      latestPosition: count,
      revision: 100,
      send: { can: true, attachments: [], links: true, slowModeSeconds: 0, nextAt: null },
      ...more,
    } satisfies RoomFacts,
    member: true,
    messages: Array.from({ length: count }, (_, at) => message(at + 1)),
    /** The pages of the lists, by "filter:cursor". */
    lists: {} as Record<string, Page | Refused>,
    threads: 3,
    /** Answers in place of the server's own: an error is thrown, a promise is waited for first. */
    instead: {} as Partial<Record<Question, Error | Promise<void>>>,
    asked: [] as { question: Question; what: unknown }[],
    put: (next: Message): void => {
      const revision = server.room.revision + 1;
      server.messages = [...server.messages.filter(({ id }) => id !== next.id), next].sort(
        (a, b) => (a.position ?? Infinity) - (b.position ?? Infinity),
      );
      server.room = {
        ...server.room,
        revision,
        latestPosition: Math.max(server.room.latestPosition, next.position ?? 0),
      };
      changes.push({ revision, id: next.id, message: next });
    },
    take: (id: string): void => {
      const revision = server.room.revision + 1;
      server.messages = server.messages.filter((each) => each.id !== id);
      server.room = { ...server.room, revision };
      changes.push({ revision, id, message: null });
    },
    /** More has happened than the server hands over as changes. */
    forget: (): void => {
      oldest = server.room.revision + 1;
      server.room = { ...server.room, revision: oldest };
    },
  };

  /** Every question goes through here. What is answered is what the server holds as it is asked. */
  async function ask<Answer>(question: Question, what: unknown, answer: () => Answer) {
    server.asked.push({ question, what });
    const instead = server.instead[question];
    if (instead instanceof Error) throw instead;
    if (instead === undefined) return answer();
    let settle: () => Answer;
    try {
      const early = answer();
      settle = () => early;
    } catch (error) {
      settle = () => {
        throw error;
      };
    }
    await instead;
    return settle();
  }
  const member =
    <Answer>(answer: () => Answer) =>
    (): Answer => {
      if (!server.member) throw new Refused('not_found', 404);
      return answer();
    };
  function part(asked: RoomPart) {
    const all = server.messages.filter(({ position }) => position !== null);
    const at = (test: (position: number) => boolean): number => {
      const found = all.findIndex(({ position }) => test(position ?? 0));
      return found === -1 ? all.length : found;
    };
    let from = Math.max(0, all.length - PAGE);
    let to = all.length;
    if (asked !== 'newest') {
      if ('before' in asked) {
        to = at((position) => position >= asked.before);
        from = Math.max(0, to - PAGE);
      } else if ('after' in asked) {
        from = at((position) => position > asked.after);
        to = Math.min(all.length, from + PAGE);
      } else {
        const middle = at((position) => position > asked.around);
        from = Math.max(0, middle - PAGE / 2);
        to = Math.min(all.length, middle + PAGE / 2);
      }
    }
    return {
      messages: all.slice(from, to),
      pending: to === all.length ? server.messages.filter(({ position }) => position === null) : [],
      hasBefore: from > 0,
      hasAfter: to < all.length,
      revision: server.room.revision,
    };
  }

  const app = {
    isFocused: true,
    isOnline: true,
    isSocketOpen: false,
    session: 1,
    sent: [] as { roomId: string | null; seq: number }[],
    reader: null as RoomsReader | null,
    noted: [] as string[],
    released: [] as string[],
    drafts: new Map<string, string>(),
    lost: 0,
    returns: new Set<() => void>(),
    endings: new Set<() => void>(),
    comeBack: (): void => {
      app.isFocused = true;
      app.isOnline = true;
      for (const listener of [...app.returns]) listener();
    },
    /** The next person signs in on this device. */
    endSession: (): void => {
      app.session += 1;
      for (const listener of [...app.endings]) listener();
      app.drafts.clear();
    },
  };
  const on = (set: Set<() => void>) => (listener: () => void) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  const hold = () => {
    const own = app.session;
    return () => own === app.session;
  };

  const host: ChatsHost<Types> = {
    requests: {
      chats: (filter, cursor) => {
        const asked = `${filter}:${cursor ?? ''}`;
        return ask('chats', asked, () => {
          const page = server.lists[asked] ?? new Refused('internal', 500);
          if (page instanceof Refused) throw page;
          return page;
        });
      },
      unread: () => ask('unread', null, () => countOf(server.threads)),
      room: (id) =>
        ask('room', id, () =>
          server.member ? { access: 'member', room: server.room } : { access: 'none' },
        ),
      messages: (_id, asked) =>
        ask(
          'messages',
          asked,
          member(() => part(asked)),
        ),
      changes: (_id, after, epoch) =>
        ask(
          'changes',
          after,
          member(() => {
            const { revision } = server.room;
            const none = { changed: [], removedIds: [], revision, more: false };
            if (after < oldest || epoch !== server.room.epoch) return { ...none, reset: true };
            const last = new Map(
              changes.filter((each) => each.revision > after).map((each) => [each.id, each]),
            );
            return {
              ...none,
              changed: [...last.values()].flatMap((each) => each.message ?? []),
              removedIds: [...last.values()].flatMap((each) =>
                each.message === null ? [each.id] : [],
              ),
              reset: false,
            };
          }),
        ),
      send: (_id, input) =>
        ask(
          'send',
          input,
          member(() => {
            const held = server.messages.find(({ sendKey }) => sendKey === input.sendKey);
            if (held !== undefined) return held;
            const next = message(server.room.latestPosition + 1, {
              own: true,
              sendKey: input.sendKey,
              body: input.body ?? null,
              canRemove: true,
            });
            server.put(next);
            return next;
          }),
        ),
      read: (_id, _epoch, position) =>
        ask(
          'read',
          position,
          member(() => ({ position })),
        ),
    },
    errors: {
      refusalOf: (error) =>
        error instanceof Refused
          ? {
              code: error.code,
              fields: error.fields,
              retryAfterSeconds: error.retryAfterSeconds,
              status: error.status,
              wireStatus: error.status,
            }
          : null,
      sessionOver: () => new SessionOver(),
      isSessionOver: (error) => error instanceof SessionOver,
    },
    socket: {
      isOpen: () => app.isSocketOpen,
      send: (text) => {
        if (!app.isSocketOpen) return false;
        app.sent.push(JSON.parse(text) as (typeof app.sent)[number]);
        return true;
      },
      read: (next) => {
        app.reader = next;
      },
      badFrame: BAD_FRAME,
    },
    session: { hold, onEnd: on(app.endings) },
    holdPerson: hold,
    app: {
      isFocused: () => app.isFocused,
      isOnline: () => app.isOnline,
      onReturn: on(app.returns),
    },
    files: {
      noteSent: (key) => app.noted.push(key),
      release: (key) => app.released.push(key),
    },
    drafts: {
      read: (id) => app.drafts.get(id) ?? '',
      write: (id, text) => app.drafts.set(id, text),
      remove: (id) => app.drafts.delete(id),
    },
    now: () => Date.now(),
    nameOf: ({ name }) => name,
    readAgain: (client, keys) => {
      for (const queryKey of keys) void client.invalidateQueries({ queryKey });
    },
    onRoomLost: () => {
      app.lost += 1;
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1_000 } } });
  const chats = createChats<Types>(host);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);

  return {
    server,
    app,
    host,
    client,
    chats,
    asked: (question: Question): unknown[] =>
      server.asked.filter((each) => each.question === question).map(({ what }) => what),
    draw: <Result, Props>(hook: (props: Props) => Result, initialProps: Props) =>
      renderHook(hook, { wrapper, initialProps }),
  };
}

export type World = ReturnType<typeof world>;

/** Time goes on, and what was waited for is drawn, with what that asks for in turn. */
export async function step(ms = 0): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  // An answer is drawn a moment after it came.
  for (let times = 0; times < 5; times += 1) await act(() => vi.advanceTimersByTimeAsync(1));
}

/** A promise and what settles it. */
export function gate(): { ready: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}
