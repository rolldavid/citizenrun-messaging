import type { ConversationState, StartMode } from '../schemas/messages.ts';
import { GROUP_NAME_MAX } from '../rooms/limits.ts';

// The rules of a new chat: whom one can choose, where a choice leads, and the name of a group.

export const PICKER_MIN_CODE_POINTS = 2;
export const PICKER_QUERY_MAX = 200;
/** People of the newest active conversations that are offered before a search. */
export const RECENT_MAX = 10;

/** The other members of the newest active conversations of the loaded inbox pages, each once. */
export function recentRecipients<Person extends { id: string }>(
  inboxPages:
    readonly { items: readonly { state: ConversationState; other: Person }[] }[] | undefined,
  viewerId: string,
): Person[] {
  if (inboxPages === undefined) return [];
  const active = inboxPages
    .flatMap((page) => page.items)
    .filter((conversation) => conversation.state === 'active')
    .slice(0, RECENT_MAX);
  const seen = new Set<string>([viewerId]);
  const people: Person[] = [];
  for (const conversation of active) {
    const other = conversation.other;
    if (seen.has(other.id)) continue;
    seen.add(other.id);
    people.push(other);
  }
  return people;
}

/** The search's accounts without the viewer, who cannot message themself. */
export function pickerResults<Person extends { id: string }>(
  people: readonly Person[],
  viewerId: string,
): Person[] {
  return people.filter(({ id }) => id !== viewerId);
}

/** The text the picker searches with: trimmed, one leading '@' dropped; null below two code points. */
export function normalizePickerQuery(text: string): string | null {
  const trimmed = text.trim();
  const bare = (trimmed.startsWith('@') ? trimmed.slice(1) : trimmed).trim();
  if (Array.from(bare).length < PICKER_MIN_CODE_POINTS) return null;
  return bare.slice(0, PICKER_QUERY_MAX);
}

/** The picker's status; a failed search reads idle, and the application says so itself. */
export function pickerStatus(
  query: string | null,
  search: 'idle' | 'loading' | 'ready' | 'error',
  resultCount: number,
): 'idle' | 'loading' | 'ready' | 'empty' {
  if (query === null) return 'idle';
  switch (search) {
    case 'loading':
      return 'loading';
    case 'error':
    case 'idle':
      return 'idle';
    case 'ready':
      return resultCount === 0 ? 'empty' : 'ready';
  }
}

export type PickOutcome =
  | { kind: 'conversation'; id: string }
  /** A pair without a conversation: its first message makes one. */
  | { kind: 'new'; userId: string }
  | { kind: 'refuse'; code: 'messages_not_allowed' | 'not_found' };

/** Where a pick leads: the conversation of the two, a new one, or a refusal. */
export function pickOutcome(
  lookup: { conversation: { id: string } | null; startMode: StartMode | null },
  userId: string,
): PickOutcome {
  const { conversation, startMode } = lookup;
  if (conversation !== null) return { kind: 'conversation', id: conversation.id };
  switch (startMode) {
    case 'not_allowed':
      return { kind: 'refuse', code: 'messages_not_allowed' };
    case 'active':
    case 'request':
      return { kind: 'new', userId };
    case null:
      return { kind: 'refuse', code: 'not_found' };
  }
}

export type GroupNameError = 'required' | 'too_long' | 'invalid_format' | 'links_not_allowed';

/**
 * Why a name cannot stand, as far as the app can tell: it is empty, or too long. The server knows
 * the rest, and its answer is read by `refusedName`.
 */
export function nameErrorOf(raw: string): GroupNameError | null {
  const name = raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(name)) return 'required';
  return Array.from(name).length > GROUP_NAME_MAX ? 'too_long' : null;
}

/** An answer that refuses a request: its code, and what was wrong with each field. */
export type Refusal = { code: string; fields: Readonly<Record<string, string | undefined>> };

/** What the server had against the name; null where it was something else. */
export function refusedName(refusal: Refusal | null): GroupNameError | null {
  const code = refusal?.fields['name'];
  if (code === undefined || code === 'required' || code === 'too_long') return code ?? null;
  // A link is the one thing a name may not hold that has no code of its own.
  return code === 'not_allowed' ? 'links_not_allowed' : 'invalid_format';
}

/** The people an invitation may not reach. The server names them by their place in the request. */
export function refusedPeople(refusal: Refusal | null, inviteeIds: readonly string[]): string[] {
  if (refusal?.code !== 'invite_not_allowed') return [];
  return Object.keys(refusal.fields).flatMap((field) => {
    const id = inviteeIds[Number(/^inviteeIds\.(\d+)$/.exec(field)?.[1])];
    return id === undefined ? [] : [id];
  });
}
