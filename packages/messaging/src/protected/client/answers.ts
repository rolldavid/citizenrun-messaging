import type { Base64Url, EnvelopeAnswer, ProtectedRoutes, QueueAnswer, Uuid } from '../types.ts';
import { PROTECTED_LIMITS } from '../types.ts';
import { fromBase64Url } from './bytes.ts';

// The server's answers are looked at before anything goes by them. One row that makes no sense says
// nothing about the others, so each is judged by itself.

type Raw = Readonly<Record<string, unknown>>;
export const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null;
export const isId = (value: unknown): value is Uuid =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isTurn = (value: unknown): value is number =>
  isCount(value) && value <= PROTECTED_LIMITS.turnMax;
const isYesOrNo = (value: unknown): value is boolean => typeof value === 'boolean';
const isTime = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));
const isBytes = (value: unknown): value is Base64Url =>
  typeof value === 'string' && fromBase64Url(value) !== null;
type Test = (value: unknown) => boolean;
const orNull =
  (test: Test): Test =>
  (value) =>
    value === null || test(value);
const oneOf =
  (...names: readonly string[]): Test =>
  (value) =>
    names.includes(value as string);
const listOf =
  (test: Test): Test =>
  (value) =>
    Array.isArray(value) && value.every(test);
const shapedAs =
  (shape: Readonly<Record<string, Test>>): Test =>
  (value) =>
    isRaw(value) && Object.entries(shape).every(([name, test]) => test(value[name]));

const QUEUE = shapedAs({
  chat: isId,
  kind: oneOf('dm', 'group', 'own'),
  conversationId: orNull(isId),
  roomId: orNull(isId),
  period: isTurn,
  epoch: isTurn,
  head: isCount,
  invitedAt: orNull(isCount),
  isRequest: isYesOrNo,
  person: orNull(isId),
  read: orNull(isId),
  otherRead: orNull(isId),
  isCleared: isYesOrNo,
  lists: isCount,
});
/** One that makes no sense asks for nothing. Nobody else's chat stands still for it. */
export const isAsking = shapedAs({ account: isId, device: isId, package: isBytes });
export const isQueue = (value: unknown): value is QueueAnswer => QUEUE(value);

type FetchedQueue = ProtectedRoutes['POST /chat-queues/envelopes']['answer']['queues'][number];
const ENVELOPE = shapedAs({
  place: isCount,
  period: isTurn,
  epoch: isTurn,
  kind: oneOf('text', 'change', 'start'),
  message: orNull(isId),
  bytes: orNull(isBytes),
  createdAt: isTime,
});
const FETCHED = shapedAs({
  chat: isId,
  envelopes: listOf(ENVELOPE),
  head: isCount,
  ended: isCount,
  lostChange: isYesOrNo,
});
/** Places go up from the one that was asked for, and none is above the newest one. */
export function isFetched(value: unknown, after: number): value is FetchedQueue {
  if (!FETCHED(value)) return false;
  const { envelopes, head, ended } = value as FetchedQueue;
  const isUp = (one: EnvelopeAnswer, at: number): boolean =>
    one.place > (envelopes[at - 1]?.place ?? after);
  return envelopes.every(isUp) && Math.max(ended, envelopes.at(-1)?.place ?? 0) <= head;
}

const PEOPLE = shapedAs({
  lists: isCount,
  gone: (value) => value === undefined || listOf(isId)(value),
  count: (value) => value === undefined || isCount(value),
  people: listOf(
    shapedAs({
      account: isId,
      role: oneOf('owner', 'admin', 'member', 'invited'),
      identity: orNull((value) => typeof value === 'string'),
      listNumber: orNull(isTurn),
      devices: listOf(isId),
      absent: listOf(isId),
      isClosed: isYesOrNo,
      isSuspended: (value) => value === undefined || isYesOrNo(value),
    }),
  ),
});
type People = ProtectedRoutes['GET /chat-queues/{id}/people']['answer'];
export const isPeople = (value: unknown): value is NonNullable<People> => PEOPLE(value);

type List = ProtectedRoutes['POST /chat-identities']['answer']['lists'][number];
const LIST = shapedAs({ account: isId, entries: listOf(isBytes) });
/** A list that is longer than any list may be is not read at all. */
export const isList = (value: unknown): value is List =>
  isRaw(value) &&
  Array.isArray(value['entries']) &&
  value['entries'].length <= PROTECTED_LIMITS.listEntries &&
  LIST(value);

/** What a row that makes no sense is about, when it says that much. */
export const nameIn = (value: unknown, name: string): Uuid | null => {
  const id = isRaw(value) ? value[name] : null;
  return isId(id) ? id : null;
};
