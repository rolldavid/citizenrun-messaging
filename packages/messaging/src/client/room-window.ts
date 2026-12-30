import type { RoomChanges, RoomMessage, RoomPage, RoomReply } from './shapes.ts';

// The part of a room that is read: messages without a gap between them, by rising position, and how
// far the room's changes are known. Every rule here is pure.

export type RoomWindow<Person, Shared> = {
  messages: readonly RoomMessage<Person, Shared>[];
  /** One's own that have no place in the room yet. */
  pending: readonly RoomMessage<Person, Shared>[];
  hasBefore: boolean;
  hasAfter: boolean;
  revision: number;
  /** The messages that came while the room was open, by their ids: these alone are new on screen. */
  arrived: readonly string[];
};

/** The most messages held at once: reading on lets go of those farthest from the reader. */
export const WINDOW_MOST = 400;
/**
 * What is left once that is too much: a page less. As many rows let go of as came would leave the list
 * with the same number, and it then loses the reader's place.
 */
const WINDOW_LEFT = 350;

type Placed<Person, Shared> = RoomMessage<Person, Shared> & { position: number };

function isPlaced<Person, Shared>(
  message: RoomMessage<Person, Shared>,
): message is Placed<Person, Shared> {
  return message.position !== null;
}

function placeOf<Person, Shared>(message: RoomMessage<Person, Shared> | undefined): number | null {
  return message?.position ?? null;
}

export function windowOf<Person, Shared>(
  page: RoomPage<Person, Shared>,
): RoomWindow<Person, Shared> {
  return {
    messages: page.messages,
    pending: page.pending,
    hasBefore: page.hasBefore,
    hasAfter: page.hasAfter,
    revision: page.revision,
    arrived: [],
  };
}

export function oldestOf<Person, Shared>(window: RoomWindow<Person, Shared>): number | null {
  return placeOf(window.messages[0]);
}

export function newestOf<Person, Shared>(window: RoomWindow<Person, Shared>): number | null {
  return placeOf(window.messages.at(-1));
}

/** The page before the oldest one held. The newest are let go of where it gets too much. */
export function withOlder<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  page: RoomPage<Person, Shared>,
): RoomWindow<Person, Shared> {
  const oldest = oldestOf(window);
  const before = page.messages.filter(({ position }) => (position ?? 0) < (oldest ?? Infinity));
  const all = [...before, ...window.messages];
  const drops = all.length > WINDOW_MOST;
  return {
    ...window,
    messages: drops ? all.slice(0, WINDOW_LEFT) : all,
    hasBefore: page.hasBefore,
    hasAfter: window.hasAfter || drops,
  };
}

/** The page after the newest one held. The oldest are let go of where it gets too much. */
export function withNewer<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  page: RoomPage<Person, Shared>,
): RoomWindow<Person, Shared> {
  const newest = newestOf(window);
  const after = page.messages.filter(({ position }) => (position ?? 0) > (newest ?? -1));
  const all = [...window.messages, ...after];
  const drops = all.length > WINDOW_MOST;
  return {
    ...window,
    messages: drops ? all.slice(-WINDOW_LEFT) : all,
    hasBefore: window.hasBefore || drops,
    hasAfter: page.hasAfter,
  };
}

/** One message as it stands now, put where it belongs. One outside of what is held is left out. */
function put<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  message: RoomMessage<Person, Shared>,
): RoomWindow<Person, Shared> {
  const pending = window.pending.filter(({ id }) => id !== message.id);
  if (!isPlaced(message)) {
    return { ...window, pending: [...pending, message] };
  }
  const at = window.messages.findIndex(({ id }) => id === message.id);
  if (at !== -1) {
    const messages = window.messages.map((held, index) => (index === at ? message : held));
    return { ...window, pending, messages };
  }
  const { position } = message;
  const oldest = oldestOf(window);
  const newest = newestOf(window);
  const isBefore = oldest !== null && position < oldest && window.hasBefore;
  const isAfter = window.hasAfter && (newest === null || position > newest);
  if (isBefore || isAfter) return { ...window, pending };
  // Most often it is the newest.
  let to = window.messages.length;
  while (to > 0 && (window.messages[to - 1]?.position ?? 0) > position) to -= 1;
  return {
    ...window,
    pending,
    messages: [...window.messages.slice(0, to), message, ...window.messages.slice(to)],
  };
}

/** Marks those of `changed` as arrived that `before` did not hold and `after` does. */
function withArrivals<Person, Shared>(
  before: RoomWindow<Person, Shared>,
  after: RoomWindow<Person, Shared>,
  changed: readonly RoomMessage<Person, Shared>[],
): RoomWindow<Person, Shared> {
  const isIn = (window: RoomWindow<Person, Shared>, id: string): boolean =>
    window.messages.some((held) => held.id === id) || window.pending.some((held) => held.id === id);
  const came = changed.flatMap(({ id }) => (isIn(after, id) && !isIn(before, id) ? [id] : []));
  return came.length === 0
    ? after
    : { ...after, arrived: [...before.arrived, ...came].slice(-WINDOW_MOST) };
}

/**
 * Whether a message is gone for this person: taken back, or of somebody who is hidden from them. One
 * that lies outside of the part held is not known to be.
 */
export function isGone<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  { id, position }: { id: string; position: number | null },
): boolean {
  const held = window.messages.find((message) => message.id === id);
  if (held !== undefined) return held.status === 'removed';
  if (position === null) return !window.pending.some((message) => message.id === id);
  const oldest = oldestOf(window);
  const newest = newestOf(window);
  const isBefore = window.hasBefore && (oldest === null || position < oldest);
  const isAfter = window.hasAfter && (newest === null || position > newest);
  return !isBefore && !isAfter;
}

/** The same answer with nothing of what it answers. */
export const unseen = <Person>(reply: RoomReply<Person>): RoomReply<Person> => ({
  messageId: reply.messageId,
  position: null,
  author: null,
  text: null,
  attachment: null,
});

/** Answers name nothing of a message that is gone: neither its words nor who wrote them. */
function forget<Person, Shared>(
  messages: readonly RoomMessage<Person, Shared>[],
  gone: ReadonlySet<string>,
) {
  return messages.map((message) =>
    message.replyTo !== null && gone.has(message.replyTo.messageId)
      ? { ...message, replyTo: unseen(message.replyTo) }
      : message,
  );
}

/**
 * The room after what has changed in it. An answer older than what is known changes nothing. Where it
 * gets too much, a reader at the end loses the oldest, and one further up the newest.
 */
export function withChanges<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  changes: RoomChanges<Person, Shared>,
  reader: { atEnd: boolean },
): RoomWindow<Person, Shared> {
  if (changes.reset || changes.revision < window.revision) return window;
  const removed = new Set(changes.removedIds);
  let next: RoomWindow<Person, Shared> = { ...window, revision: changes.revision };
  for (const message of changes.changed) next = put(next, message);
  const isHere = ({ id }: RoomMessage<Person, Shared>): boolean => !removed.has(id);
  const gone = new Set([
    ...changes.removedIds,
    ...changes.changed.flatMap(({ id, status }) => (status === 'removed' ? [id] : [])),
  ]);
  if (removed.size > 0) {
    next = {
      ...next,
      messages: next.messages.filter(isHere),
      pending: next.pending.filter(isHere),
    };
  }
  if (gone.size > 0) next = { ...next, messages: forget(next.messages, gone) };
  next =
    reader.atEnd || next.messages.length <= WINDOW_MOST
      ? trimmed(next)
      : { ...next, messages: next.messages.slice(0, WINDOW_MOST), hasAfter: true };
  return withArrivals(window, next, changes.changed);
}

/** One's own message as the server answered it. The changes of others are still to be asked for. */
export function withSent<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  message: RoomMessage<Person, Shared>,
): RoomWindow<Person, Shared> {
  return withArrivals(window, trimmed(put(window, message)), [message]);
}

/** A message one took back: its place stays, with nothing in it. */
export function withRemoved<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  id: string,
): RoomWindow<Person, Shared> {
  const messages = window.messages.map((message): RoomMessage<Person, Shared> =>
    message.id === id
      ? {
          ...message,
          status: 'removed',
          author: null,
          body: null,
          replyTo: null,
          attachment: null,
          shared: null,
          canRemove: false,
        }
      : message,
  );
  return {
    ...window,
    messages: forget(messages, new Set([id])),
    pending: window.pending.filter((message) => message.id !== id),
  };
}

/** What arrived at the end pushes the oldest out. */
function trimmed<Person, Shared>(window: RoomWindow<Person, Shared>): RoomWindow<Person, Shared> {
  if (window.messages.length <= WINDOW_MOST) return window;
  return { ...window, messages: window.messages.slice(-WINDOW_LEFT), hasBefore: true };
}

/** What is kept of a room that is left: its end, for the next visit; nothing where it is far away. */
export function keptOf<Person, Shared>(
  window: RoomWindow<Person, Shared>,
  most: number,
): RoomWindow<Person, Shared> | null {
  if (window.hasAfter) return null;
  if (window.messages.length <= most) return { ...window, arrived: [] };
  return { ...window, messages: window.messages.slice(-most), hasBefore: true, arrived: [] };
}
