import { StoreError } from './store.ts';

// One core for an account and a device, however many pages are open. Two cores that both go on from the
// same stored keys use a key twice. So one page holds the lock and runs the engine, and the others ask
// it over a channel between the pages. When that page goes, the next one takes the lock, opens the
// engine from the store, and is asked what is still unanswered.
//
// A question may therefore be asked twice. Everything that can be asked for has to stand that: what is
// sent carries an id made by the one who asks.

/** Fits a browser's `navigator.locks`. */
export interface Locks {
  request(
    name: string,
    options: { signal: AbortSignal } | { ifAvailable: true },
    held: (lock: unknown) => Promise<void>,
  ): Promise<unknown>;
}
/** Fits a browser's `BroadcastChannel`: what is posted reaches every other page, and not this one. */
export interface Channel {
  postMessage(message: unknown): void;
  onmessage: unknown;
  close(): void;
}
export type PagesHost = {
  locks: Locks;
  /** `null` where there is only one page, as on a phone. */
  openChannel: ((name: string) => Channel) | null;
  newId: () => string;
  /** Calls once after so many seconds; the answer takes it back. */
  later: (seconds: number, work: () => void) => () => void;
};

/**
 * A question with something in it that must not stay: it is asked of one engine and no second one. `forget`
 * overwrites it, as soon as an engine has it, or after so many seconds without one. The question fails with `code`
 * then, and also when that engine goes before it has answered.
 */
export type AskedOnce = { forSeconds: number; forget: () => void; code: string };

/** What the one that runs answers to the rest. Both ways carry plain data only. */
export interface Engine {
  answer(name: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
}
export interface OneOfMany {
  /** Asks the engine, here or in another page. */
  ask(name: string, input: unknown, once?: AskedOnce): Promise<unknown>;
  /** Whether the engine runs here. */
  isHolder(): boolean;
  close(): Promise<void>;
}

/** What an engine throws on purpose: its code and what belongs to it cross over to the page that asked. */
export class AskedError extends Error {
  override readonly name = 'AskedError';
  readonly code: string;
  readonly detail: unknown;
  constructor(code: string, detail: unknown = null) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

type Message =
  /** `isOnce`: it is done once, however often it arrives. */
  | { is: 'ask'; id: string; name: string; input: unknown; isOnce: boolean }
  /** The engine that runs under that name has the question. */
  | { is: 'begun'; id: string; by: string }
  | { is: 'answer'; id: string; answer: unknown }
  | { is: 'failure'; id: string; code: string; detail: unknown }
  | { is: 'news'; news: unknown }
  /** A new page, which wants what all of them share. */
  | { is: 'hello' }
  /** A page runs the engine: whatever is unanswered is asked again. */
  | { is: 'here'; shared: unknown; by: string }
  /** The engine could not be opened. */
  | { is: 'not_here'; code: string; detail?: unknown };

type Asked = {
  name: string;
  input: unknown;
  once: (AskedOnce & { by: string | null; cancel: () => void }) | null;
  resolve: (answer: unknown) => void;
  reject: (error: AskedError) => void;
};

export function oneOfMany(input: {
  host: PagesHost;
  /** Holds the account and the device. */
  name: string;
  /** Called in the page that holds the lock, once; `tell` reaches every page, this one too. */
  open: (tell: (news: unknown) => void) => Promise<Engine>;
  onNews: (news: unknown) => void;
  /** What every page has to have, so that any of them can run the engine after the one that does. */
  shared?: { give: () => unknown; take: (given: unknown) => void };
}): OneOfMany {
  const { host, name, open, onNews, shared } = input;
  const channel = host.openChannel?.(name) ?? null;
  const unanswered = new Map<string, Asked>();
  // Questions of other pages that are being answered: one that is asked again is not begun again.
  const underway = new Set<string>();
  const doneOnce = new Set<string>();
  const ending = new AbortController();
  const self = host.newId();
  let engine: Engine | null = null;
  let release: (() => void) | null = null;
  let isClosed = false;

  const post = (message: Message): void => {
    if (!isClosed) channel?.postMessage(message);
  };
  const ask = (id: string, { name: question, input: about, once }: Asked): void => {
    post({ is: 'ask', id, name: question, input: about, isOnce: once !== null });
  };
  const sayHere = (): void => {
    post({ is: 'here', shared: shared?.give() ?? null, by: self });
  };
  const failureOf = (error: unknown): { code: string; detail: unknown } =>
    // Why a store does not open is for the page to say. The words of anything unforeseen stay here: they may hold what was asked.
    error instanceof AskedError
      ? { code: error.code, detail: error.detail }
      : error instanceof StoreError
        ? { code: error.code, detail: error.canBeLetIn ? { canBeLetIn: true } : null }
        : { code: 'failed', detail: null };
  const settle = (id: string, how: (asked: Asked) => void): void => {
    const asked = unanswered.get(id);
    if (asked === undefined) return;
    unanswered.delete(id);
    asked.once?.cancel();
    if (asked.once?.by === null) asked.once.forget();
    how(asked);
  };
  /** That engine has what was asked: nothing of it stays here. */
  const begun = (id: string, by: string): void => {
    const asked = unanswered.get(id);
    if (asked?.once == null || asked.once.by !== null) return;
    asked.once.by = by;
    asked.once.cancel();
    asked.input = null;
    // An engine of this page takes the thing itself, and overwrites it once it is where it belongs.
    if (by !== self) asked.once.forget();
  };
  /** What only the engine before had goes to no other one: whoever asked has to ask anew. */
  const wasOfAnother = (id: string, { once }: Asked, now: string): boolean => {
    if (once === null || once.by === null || once.by === now) return false;
    settle(id, ({ reject }) => {
      reject(new AskedError(once.code));
    });
    return true;
  };
  const answerHere = (id: string, running: Engine): void => {
    const asked = unanswered.get(id);
    if (asked === undefined || wasOfAnother(id, asked, self)) return;
    const { name: question, input: about } = asked;
    begun(id, self);
    running.answer(question, about).then(
      (answer) => {
        settle(id, ({ resolve }) => {
          resolve(answer);
        });
      },
      (error: unknown) => {
        settle(id, ({ reject }) => {
          const { code, detail } = failureOf(error);
          reject(new AskedError(code, detail));
        });
      },
    );
  };
  const refuseAll = (code: string, detail: unknown = null): void => {
    for (const id of [...unanswered.keys()]) {
      settle(id, ({ reject }) => {
        reject(new AskedError(code, detail));
      });
    }
  };

  const onMessage = (message: Message): void => {
    if (isClosed) return;
    switch (message.is) {
      case 'ask': {
        const { id } = message;
        if (engine === null || underway.has(id) || doneOnce.has(id)) return;
        underway.add(id);
        if (message.isOnce) doneOnce.add(id);
        post({ is: 'begun', id, by: self });
        engine
          .answer(message.name, message.input)
          .then(
            (answer) => {
              post({ is: 'answer', id, answer });
            },
            (error: unknown) => {
              post({ is: 'failure', id, ...failureOf(error) });
            },
          )
          .finally(() => underway.delete(id));
        return;
      }
      case 'begun':
        begun(message.id, message.by);
        return;
      case 'answer':
        settle(message.id, ({ resolve }) => {
          resolve(message.answer);
        });
        return;
      case 'failure':
        settle(message.id, ({ reject }) => {
          reject(new AskedError(message.code, message.detail));
        });
        return;
      case 'news':
        onNews(message.news);
        return;
      case 'hello':
        if (engine !== null) sayHere();
        return;
      case 'here':
        shared?.take(message.shared);
        for (const [id, asked] of [...unanswered]) {
          // A page of an older version does not say who it is, and that is not the one that has begun it.
          if (asked.once !== null && asked.once.by === message.by) continue;
          if (wasOfAnother(id, asked, message.by)) continue;
          ask(id, asked);
        }
        return;
      case 'not_here':
        refuseAll(message.code, message.detail);
    }
  };
  if (channel !== null) {
    channel.onmessage = ({ data }: { data: Message }) => {
      onMessage(data);
    };
    if (shared !== undefined) post({ is: 'hello' });
  }

  const tell = (news: unknown): void => {
    if (isClosed) return;
    post({ is: 'news', news });
    onNews(news);
  };
  const hold = async (): Promise<void> => {
    if (isClosed) return;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened: Engine;
    try {
      opened = await open(tell);
    } catch (error) {
      // The lock is given on: another page may do better, as with a newer version of the application.
      const { code, detail } = failureOf(error);
      post({ is: 'not_here', code, detail });
      refuseAll(code, detail);
      return;
    }
    // Closed while it was opening: it goes before the lock does.
    if (ending.signal.aborted) {
      await opened.close();
      return;
    }
    engine = opened;
    for (const id of [...unanswered.keys()]) answerHere(id, opened);
    sayHere();
    await released;
    engine = null;
    await opened.close();
  };
  const held = host.locks.request(name, { signal: ending.signal }, hold).then(
    () => undefined,
    () => undefined,
  );

  return {
    isHolder: () => engine !== null,
    ask: (question, about, once) =>
      new Promise((resolve, reject) => {
        if (isClosed || ending.signal.aborted) {
          once?.forget();
          reject(new AskedError('closed'));
          return;
        }
        const id = host.newId();
        const giveUp = (): void => {
          settle(id, () => {
            reject(new AskedError(once?.code ?? 'failed'));
          });
        };
        const asked: Asked = { name: question, input: about, once: null, resolve, reject };
        if (once !== undefined) {
          asked.once = { ...once, by: null, cancel: host.later(once.forSeconds, giveUp) };
        }
        unanswered.set(id, asked);
        if (engine !== null) answerHere(id, engine);
        else ask(id, asked);
      }),
    async close() {
      if (!ending.signal.aborted) {
        ending.abort();
        refuseAll('closed');
        release?.();
      }
      await held;
      if (isClosed) return;
      isClosed = true;
      channel?.close();
    },
  };
}

/** Locks within one process, for where the system has none: a second engine waits for the first to end. */
export function processLocks(): Locks {
  const last = new Map<string, Promise<void>>();
  return {
    async request(name, options, held) {
      const isOver = (): boolean => 'signal' in options && options.signal.aborted;
      if ('ifAvailable' in options && last.has(name)) return held(null);
      const before = last.get(name) ?? Promise.resolve();
      const mine = before.then(() => (isOver() ? undefined : held({ name })));
      const ended = mine.catch(() => undefined);
      last.set(name, ended);
      await mine;
      if (last.get(name) === ended) last.delete(name);
    },
  };
}
