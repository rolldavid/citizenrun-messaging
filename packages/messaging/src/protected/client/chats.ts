import { ProtectedError } from '../types.ts';
import type { ContactView, ProtectedContent, Uuid } from '../types.ts';
import type { Engine } from './engine.ts';
import { AskedError } from './one-of-many.ts';
import type { Engine as AskedEngine, OneOfMany } from './one-of-many.ts';
import { PostError } from './post.ts';
import { StoreError } from './store.ts';
import { listView, threadView } from './views.ts';
import type { ChatView, NumbersView, PersonView, ThisDevice, ThreadView } from './views.ts';

/**
 * What an application asks of the protected chats. The same in the page that runs the engine and in the
 * others: every question and every answer is plain data. One that fails throws an `AskedError` with a
 * code: `offline`, `later`, `refused` with the server's code beside it, `full`, or one of the core's.
 */
export interface ProtectedChats {
  device: (ask: null) => Promise<ThisDevice>;
  /** Without chats of blocked people, newest first. */
  list: (ask: null) => Promise<ChatView[]>;
  /** The newest page, or the one before a line. Null: this device has no such chat to show. */
  thread: (ask: { chat: Uuid; before: number | null; limit: number }) => Promise<ThreadView | null>;
  /** The chat with somebody, a new one if there is none. The server hears of it with the first text. */
  chatWith: (ask: { person: Uuid }) => Promise<Uuid>;

  /** Answered when it is on this device. The same id again changes nothing. */
  send: (ask: {
    chat: Uuid;
    message: Uuid;
    content: ProtectedContent;
    replyTo: Uuid | null;
  }) => Promise<null>;
  /** "Try again". */
  sendAgain: (ask: { message: Uuid }) => Promise<null>;
  /** "Discard". False: it may have been sent, and stays. */
  discard: (ask: { message: Uuid }) => Promise<boolean>;
  remove: (ask: { chat: Uuid; message: Uuid }) => Promise<null>;
  /** Seen up to a line. In a chat of two the other one learns of it, but not while it is a request. */
  markRead: (ask: { chat: Uuid; place: number }) => Promise<null>;
  /**
   * "Delete conversation", of a chat of two: its texts and what was not sent yet go from every device of
   * this person. The other one keeps theirs and is not told. A new text brings the chat back, alone. A
   * request is declined by it.
   */
  deleteChat: (ask: { chat: Uuid }) => Promise<null>;

  accept: (ask: { chat: Uuid }) => Promise<null>;
  block: (ask: { person: Uuid; isBlocked: boolean }) => Promise<null>;
  /** Blocks as well. The id is made by the application: the same report twice is one. */
  report: (ask: { id: Uuid; person: Uuid }) => Promise<null>;
  /** Everybody this person has blocked, whenever the application has read it. */
  setBlocked: (ask: { people: readonly Uuid[] }) => Promise<null>;

  numbers: (ask: { person: Uuid }) => Promise<NumbersView>;
  /** "They match", with the `code` of the digits that were shown. */
  match: (ask: { person: Uuid; code: string }) => Promise<PersonView>;
  scan: (ask: { person: Uuid; code: string }) => Promise<{ matches: boolean; person: PersonView }>;

  /**
   * "Start fresh", when `device` says that this one is new and there are others. The server wants a sign-in
   * of the last minutes, and refuses with `recent_sign_in_required` otherwise.
   */
  startFresh: (ask: null) => Promise<null>;

  sync: (ask: null) => Promise<null>;
  /** A frame of the server: a chat has something new. */
  heard: (ask: { chat: Uuid; head: number }) => Promise<null>;
  /** The frame `chat_read`. `isOwn`: another device of this person has shown it. */
  heardRead: (ask: { chat: Uuid; message: Uuid; isOwn: boolean }) => Promise<null>;
  /** The frame `chat_cleared`. */
  heardCleared: (ask: { chat: Uuid; place: number }) => Promise<null>;
}
type Question = keyof ProtectedChats;

const personView = ({ account, identityChangedAt, compared }: ContactView): PersonView => ({
  account,
  changedAt: identityChangedAt,
  compared: compared === null ? null : { at: compared.at, stillTrue: compared.stillTrue },
});

/** The questions, answered by the engine itself. */
export function chatsOf(engine: Engine): ProtectedChats {
  const { core, kept } = engine;
  const personOf = async (account: Uuid): Promise<PersonView> =>
    personView(await core.lists.contact(account, engine.now()));
  return {
    device: () =>
      Promise.resolve({
        account: core.device.account,
        ...engine.device,
        round: engine.state,
      }),
    list: () => listView(kept),
    thread: (ask) => threadView(kept, { ...ask, chat: kept.chatOf(ask.chat) }, personOf),
    chatWith: ({ person }) => engine.begin(person),
    async send(ask) {
      await engine.send(ask);
      return null;
    },
    async sendAgain({ message }) {
      await engine.sendAgain(message);
      return null;
    },
    discard: ({ message }) => engine.discard(message),
    async remove({ chat, message }) {
      await engine.remove(chat, message);
      return null;
    },
    async markRead({ chat, place }) {
      await engine.markRead(chat, place);
      return null;
    },
    async deleteChat({ chat }) {
      await engine.deleteChat(chat);
      return null;
    },
    async accept({ chat }) {
      await engine.accept(chat);
      return null;
    },
    async block({ person, isBlocked }) {
      await engine.block(person, isBlocked);
      return null;
    },
    async report({ id, person }) {
      await engine.report(id, person);
      return null;
    },
    async setBlocked({ people }) {
      await engine.setBlocked(people);
      return null;
    },
    async numbers({ person }) {
      const { digits, code } = await core.numbers.make(person, engine.now());
      return { digits, code, person: await personOf(person) };
    },
    match: async ({ person, code }) => personView((await engine.compare(person, code)).contact),
    async scan({ person, code }) {
      const { matches, contact } = await engine.compare(person, code);
      return { matches, person: personView(contact) };
    },
    async startFresh() {
      await engine.startFresh();
      return null;
    },
    async sync() {
      await engine.sync();
      return null;
    },
    heard({ chat, head }) {
      engine.heard(chat, head);
      return Promise.resolve(null);
    },
    async heardRead({ chat, message, isOwn }) {
      await engine.heardRead(chat, message, isOwn);
      return null;
    },
    async heardCleared({ chat, place }) {
      await engine.heardCleared(chat, place);
      return null;
    },
  };
}

const askedError = (error: unknown): unknown => {
  if (error instanceof ProtectedError || error instanceof StoreError) {
    return new AskedError(error.code);
  }
  if (!(error instanceof PostError)) return error;
  return new AskedError(error.code === 'no_answer' ? 'offline' : error.code, error.reason);
};

/** For `oneOfMany`: the engine of this page, asked by every page. */
export function askedEngine(engine: Engine): AskedEngine {
  const chats = chatsOf(engine);
  return {
    async answer(name, input) {
      if (!Object.hasOwn(chats, name)) throw new AskedError('unknown_question');
      const question = chats[name as Question] as (ask: unknown) => Promise<unknown>;
      try {
        return await question(input);
      } catch (error) {
        throw askedError(error);
      }
    },
    close: () => engine.close(),
  };
}

const QUESTIONS = {
  device: true,
  list: true,
  thread: true,
  chatWith: true,
  send: true,
  sendAgain: true,
  discard: true,
  remove: true,
  markRead: true,
  deleteChat: true,
  accept: true,
  block: true,
  report: true,
  setBlocked: true,
  numbers: true,
  match: true,
  scan: true,
  startFresh: true,
  sync: true,
  heard: true,
  heardRead: true,
  heardCleared: true,
} as const satisfies Record<Question, true>;

/** The questions, asked of whichever page runs the engine. */
export function chatsThrough(pages: Pick<OneOfMany, 'ask'>): ProtectedChats {
  const ask =
    (name: string) =>
    (input: unknown): Promise<unknown> =>
      pages.ask(name, input);
  return Object.fromEntries(
    Object.keys(QUESTIONS).map((name) => [name, ask(name)]),
  ) as unknown as ProtectedChats;
}
