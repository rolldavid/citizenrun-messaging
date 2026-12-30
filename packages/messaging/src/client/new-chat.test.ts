import { describe, expect, it } from 'vitest';
import { groupNameOf } from '../rooms/group-name.ts';
import type { ConversationState } from '../schemas/messages.ts';
import {
  PICKER_QUERY_MAX,
  RECENT_MAX,
  nameErrorOf,
  normalizePickerQuery,
  pickOutcome,
  pickerResults,
  pickerStatus,
  recentRecipients,
  refusedName,
  refusedPeople,
} from './new-chat.ts';

const VIEWER = '01890000-0000-7000-8000-000000003000';
const OTHER = '01890000-0000-7000-8000-000000003002';

function id(n: number): string {
  return `01890000-0000-7000-8000-${String(3100 + n).padStart(12, '0')}`;
}

type Person = { id: string; name: string };

function user(n: number): Person {
  return { id: id(n), name: `Person ${String(n)}` };
}

type Item = { id: string; other: Person; state: ConversationState };

function conversation(n: number, other: Person, state: Item['state'] = 'active'): Item {
  return { id: id(200 + n), other, state };
}

function page(items: Item[]): { items: Item[] } {
  return { items };
}

describe('recentRecipients', () => {
  it('recent is the newest 10 active', () => {
    const items: Item[] = [];
    for (let n = 1; n <= 14; n += 1) {
      const state = n % 3 === 0 ? 'request_outgoing' : 'active';
      items.push(conversation(n, user(n), state));
    }
    // A repeated other: the same user again in a later active conversation.
    items.splice(4, 0, conversation(40, user(1)));
    const recent = recentRecipients([page(items.slice(0, 7)), page(items.slice(7))], VIEWER);
    const active = items.filter((item) => item.state === 'active').slice(0, RECENT_MAX);
    const expected = [...new Set(active.map((item) => item.other.id))];
    expect(recent.map((entry) => entry.id)).toEqual(expected);
    expect(expected).toHaveLength(RECENT_MAX - 1);
    expect(recent.some((entry) => entry.id === user(3).id)).toBe(false);
    expect(recent[0]).toBe(items[0]?.other);
  });

  it('drops the viewer and answers nothing with no pages', () => {
    const self = { id: VIEWER, name: 'The viewer' };
    expect(recentRecipients([page([conversation(1, self)])], VIEWER)).toEqual([]);
    expect(recentRecipients(undefined, VIEWER)).toEqual([]);
  });
});

describe('pickerResults', () => {
  it('results drop the viewer', () => {
    const self = { id: VIEWER, name: 'The viewer' };
    const results = pickerResults([user(1), self, user(2)], VIEWER);
    expect(results.map((entry) => entry.id)).toEqual([user(1).id, user(2).id]);
  });
});

describe('normalizePickerQuery', () => {
  it('query normalising', () => {
    expect(normalizePickerQuery('  @da ')).toBe('da');
    expect(normalizePickerQuery('@d')).toBeNull();
    expect(normalizePickerQuery('d')).toBeNull();
    expect(normalizePickerQuery('')).toBeNull();
    expect(normalizePickerQuery('@ ')).toBeNull();
    expect(normalizePickerQuery('@@da')).toBe('@da');
    expect(normalizePickerQuery('a'.repeat(250))).toBe('a'.repeat(PICKER_QUERY_MAX));
    expect(normalizePickerQuery('👍👍')).toBe('👍👍');
    expect(normalizePickerQuery('👍')).toBeNull();
  });
});

describe('pickerStatus', () => {
  it('picker status', () => {
    expect(pickerStatus(null, 'ready', 3)).toBe('idle');
    expect(pickerStatus(null, 'loading', 0)).toBe('idle');
    expect(pickerStatus('da', 'loading', 0)).toBe('loading');
    expect(pickerStatus('da', 'error', 0)).toBe('idle');
    expect(pickerStatus('da', 'ready', 0)).toBe('empty');
    expect(pickerStatus('da', 'ready', 2)).toBe('ready');
    expect(pickerStatus('da', 'idle', 0)).toBe('idle');
  });
});

describe('pickOutcome', () => {
  it('pick outcome', () => {
    const existing = conversation(1, user(1));
    expect(pickOutcome({ conversation: existing, startMode: null }, user(1).id)).toEqual({
      kind: 'conversation',
      id: existing.id,
    });
    for (const startMode of ['active', 'request'] as const) {
      expect(pickOutcome({ conversation: null, startMode }, OTHER)).toEqual({
        kind: 'new',
        userId: OTHER,
      });
    }
    expect(pickOutcome({ conversation: null, startMode: 'not_allowed' }, OTHER)).toEqual({
      kind: 'refuse',
      code: 'messages_not_allowed',
    });
    expect(pickOutcome({ conversation: null, startMode: null }, OTHER)).toEqual({
      kind: 'refuse',
      code: 'not_found',
    });
  });
});

describe('the name of a group', () => {
  it('is judged as the server judges it, as far as the app can', () => {
    for (const raw of [
      'Neighbors',
      '  a \n b ',
      '',
      '   ',
      '\u200B',
      'x'.repeat(80),
      'x'.repeat(81),
      '🏫'.repeat(80),
      '🏫'.repeat(81),
    ]) {
      const judged = groupNameOf(raw, () => false);
      const code = judged.ok ? null : judged.code;
      expect(nameErrorOf(raw), JSON.stringify(raw)).toBe(code);
    }
  });

  it('reads what the server had against it', () => {
    const refusal = (name: 'not_allowed' | 'invalid_format' | 'invalid_type') =>
      refusedName({ code: 'invalid_request', fields: { name } });
    expect(refusal('not_allowed')).toBe('links_not_allowed');
    expect(refusal('invalid_format')).toBe('invalid_format');
    expect(refusal('invalid_type')).toBe('invalid_format');
    expect(refusedName({ code: 'rate_limited', fields: {} })).toBeNull();
    expect(refusedName(null)).toBeNull();
  });
});

describe('who cannot be invited', () => {
  it('is found by their place in the request', () => {
    const error = {
      code: 'invite_not_allowed',
      fields: { 'inviteeIds.1': 'not_allowed', 'inviteeIds.7': 'not_allowed', other: 'required' },
    };
    expect(refusedPeople(error, ['a', 'b', 'c'])).toEqual(['b']);
    expect(refusedPeople(null, ['a'])).toEqual([]);
    expect(
      refusedPeople({ code: 'internal', fields: { 'inviteeIds.0': 'not_allowed' } }, ['a']),
    ).toEqual([]);
  });
});
