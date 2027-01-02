import { PROTECTED_LIMITS } from '../types.ts';
import type { ChatRequest, ProtectedContent, ProtectedFile, TextBefore, Uuid } from '../types.ts';
import type { PressedElsewhere } from './rows.ts';

// What another device wrote is signed by it, and may still be anything: the application of the sender may
// be another one. Only what is known is taken over, and nothing beside it.

type Fields = Readonly<Record<string, unknown>>;
export const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown, most: number): value is string =>
  typeof value === 'string' && value.length <= most;
/** Counted in code points, as the core counts them. */
const isLine = (value: unknown, most: number): value is string =>
  isText(value, 2 * most) && Array.from(value).length <= most;
/** Signs that change the direction could show other words than are there. */
const isTitle = (value: unknown): value is string =>
  isLine(value, PROTECTED_LIMITS.sharedTitleCharacters) &&
  value !== '' &&
  !/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value);
/** Never more than one part of an address. */
const isSlug = (value: unknown): value is string =>
  isText(value, PROTECTED_LIMITS.sharedSlugCharacters) &&
  /^[a-z0-9._-]+$/.test(value) &&
  value !== '.' &&
  value !== '..';
export const isId = (value: unknown): value is Uuid =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

const BODY = PROTECTED_LIMITS.textCharacters;
const NAME = 255;
/** More than any hash is long. */
const HASH = 255;
const DEVICE_NAME = 120;

function fileOf(value: unknown, handles: number): ProtectedFile | null {
  if (!isFields(value)) return null;
  const { kind, file, thumb, name, contentType, bytes, width, height, durationMs } = value;
  const isPlace = (place: unknown): place is number => isCount(place) && place < handles;
  if (
    (kind !== 'photo' && kind !== 'video' && kind !== 'file') ||
    !isPlace(file) ||
    !(thumb === null || isPlace(thumb)) ||
    !(name === null || isText(name, NAME)) ||
    !isText(contentType, NAME) ||
    !isCount(bytes) ||
    !(width === null || isCount(width)) ||
    !(height === null || isCount(height)) ||
    !(durationMs === null || isCount(durationMs))
  ) {
    return null;
  }
  return { kind, file, thumb, name, contentType, bytes, width, height, durationMs };
}

/** What stands in a chat as a bubble. The rest does something, and is not shown on its way. */
export const isShown = ({ t }: ProtectedContent): boolean =>
  t === 'text' || t === 'shared' || t === 'help';

/** What the devices of one person tell each other, as far as this application reads it. */
export type OwnWord = Extract<
  ProtectedContent,
  { t: 'own_summary' | 'own_device' | 'own_cleared' }
>;
/**
 * Of a chat note this application reads that the person has said yes: in a chat of two to whoever began it, and
 * in a group to the invitation that is named. Of a group also that they have left it, and
 * whom they have pressed something about.
 */
export type OwnAccepted = { t: 'own_chat'; chat: Uuid } & (
  | { kind: 'dm'; person: Uuid }
  | { kind: 'group'; request: ChatRequest }
  /** They have left the group, when it stood at that place. */
  | { kind: 'group'; leftAt: number; name: string | null }
  /** They have pressed something about these people. */
  | ({ kind: 'group' } & PressedElsewhere)
);
function requestOf(value: unknown): ChatRequest | null {
  if (!isFields(value)) return null;
  const { period, place, moment } = value;
  return isCount(period) && isCount(place) && isText(moment, HASH)
    ? { period, place, moment }
    : null;
}
const PRESSES: readonly unknown[] = ['invite', 'remove', 'role', 'handOver'];
const isPress = (value: unknown): value is PressedElsewhere['pressed'] => PRESSES.includes(value);
export function readOwnWord(value: unknown): OwnWord | OwnAccepted | null {
  if (!isFields(value)) return null;
  const { t, contacts, chats, device, name, chat, place, onTheirWay } = value;
  if (t === 'own_summary')
    return isCount(contacts) && isCount(chats) ? { t, contacts, chats } : null;
  if (t === 'own_chat') {
    if (!isFields(chat) || chat['isRequest'] !== false) return null;
    const { kind, chat: id, person } = chat;
    if (!isId(id)) return null;
    if (kind === 'dm') return isId(person) ? { t, kind, chat: id, person } : null;
    const { leftAt, name: called, pressed, people } = chat;
    if (kind === 'group' && isPress(pressed) && Array.isArray(people)) {
      const isDone = chat['isDone'] === true;
      return { t, kind, chat: id, pressed, people: people.filter(isId), isDone };
    }
    if (kind === 'group' && isCount(leftAt))
      return { t, kind, chat: id, leftAt, name: isText(called, NAME) ? called : null };
    const request = kind === 'group' ? requestOf(chat['request']) : null;
    return request === null ? null : { t, kind: 'group', chat: id, request };
  }
  if (t === 'own_cleared') {
    if (!isId(chat) || !isCount(place)) return null;
    const ids = Array.isArray(onTheirWay) ? onTheirWay.filter(isId) : [];
    return { t, chat, place, onTheirWay: ids };
  }
  return t === 'own_device' && isId(device) && isText(name, DEVICE_NAME)
    ? { t, device, name }
    : null;
}

/** Half a sign cannot be written as bytes: what comes out at the other end would be another text. */
const isWhole = (text: string): boolean => {
  for (const sign of text) {
    const code = sign.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
};
const isWholeIn = (value: unknown): boolean =>
  typeof value === 'string'
    ? isWhole(value)
    : typeof value !== 'object' || value === null || Object.values(value).every(isWholeIn);

/** With a sign in the place of each half of one: a name may have been cut there, and nobody has checked it. */
export const whole = <T>(value: T): T => {
  if (isWholeIn(value)) return value;
  const text = JSON.stringify(value, (_, one: unknown) =>
    typeof one === 'string'
      ? Array.from(one, (sign) => (isWhole(sign) ? sign : '\ufffd')).join('')
      : one,
  );
  return JSON.parse(text) as T;
};

/** Whether it can be read at the other end. What cannot is not taken: it would never leave. */
export const maySend = (content: ProtectedContent, files: number): boolean =>
  isWholeIn(content) && readContent(content, files) !== null;

/** Which texts one names that it was sent as before. Whatever else stands there says nothing. */
const readBefore = (value: unknown): TextBefore[] => {
  if (!Array.isArray(value) || value.length > PROTECTED_LIMITS.textsBefore) return [];
  return value.flatMap((one): TextBefore[] => {
    if (!isFields(one)) return [];
    const { message, mark } = one;
    return isId(message) && (mark === null || isText(mark, HASH)) ? [{ message, mark }] : [];
  });
};
/** What a text names that is sent once more: this one, and those it named itself. */
export const namesBefore = (
  one: TextBefore,
  { again = [] }: { again?: readonly TextBefore[] },
): readonly TextBefore[] => [...again, one].slice(-PROTECTED_LIMITS.textsBefore);
/** One the person sends once more stands where a text of now stands, whenever the one before was written. */
export function sentNow(
  one: TextBefore,
  content: Extract<ProtectedContent, { t: 'text' }>,
): ProtectedContent {
  const text = { ...content, again: namesBefore(one, content) };
  delete text.writtenAt;
  return text;
}
/** Whether two texts say the same. Only then may one stand for the other. */
export const isSameText = (one: ProtectedContent | null, two: ProtectedContent | null): boolean =>
  one?.t === 'text' &&
  two?.t === 'text' &&
  one.body === two.body &&
  JSON.stringify(one.files) === JSON.stringify(two.files);

/** What people write to each other. `null` when it is something else, or not whole. */
export function readContent(value: unknown, handles: number): ProtectedContent | null {
  if (!isFields(value)) return null;
  const { t, body } = value;
  switch (t) {
    case 'text': {
      const { files } = value;
      if (!(body === null || isLine(body, BODY)) || !Array.isArray(files)) return null;
      const read = files.map((file) => fileOf(file, handles));
      const known = read.filter((file) => file !== null);
      if (known.length !== read.length || known.length > PROTECTED_LIMITS.filesPerText) return null;
      if (body === null && known.length === 0) return null;
      const again = readBefore(value['again']);
      const writtenAt = value['writtenAt'];
      const isOfThen = again.length > 0 && isCount(writtenAt);
      return {
        ...{ t, body, files: known, ...(again.length === 0 ? {} : { again }) },
        ...(isOfThen ? { writtenAt } : {}),
      };
    }
    case 'shared': {
      const { kind, id } = value;
      // A text without them is whole: earlier versions wrote none.
      const [title, slug] = [value.title ?? null, value.slug ?? null];
      if (!(body === null || isLine(body, BODY)) || !isId(id)) return null;
      if (!(title === null || isTitle(title)) || !(slug === null || isSlug(slug))) return null;
      return kind === 'office' || kind === 'person' || kind === 'user'
        ? { t, body, kind, id, title, slug }
        : null;
    }
    case 'help':
      return isLine(body, BODY) ? { t, body } : null;
    case 'remove': {
      const { message, mark = null } = value;
      return isId(message) && (mark === null || isText(mark, HASH)) ? { t, message, mark } : null;
    }
    case 'group_name': {
      const { name, isNew } = value;
      const is = isNew === true ? { isNew } : {};
      return isText(name, NAME) && name.trim() !== '' ? { t, name, ...is } : null;
    }
    case 'leave':
      return { t };
    default:
      return null;
  }
}
