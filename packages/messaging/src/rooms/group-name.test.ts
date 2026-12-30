import { describe, expect, it } from 'vitest';
import { groupNameOf } from './group-name.ts';

// A stand-in for the application's rule.
const containsLink = (text: string): boolean =>
  /\bhttps?:\/\/|\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(text);

describe('the name of a group', () => {
  it.each([
    ['  Block   captains \n 2026 ', 'Block captains 2026'],
    ['Équipe', 'Équipe'],
    ['Neighbors 👩‍👩‍👧 ❤️', 'Neighbors 👩‍👩‍👧 ❤️'],
    ['x'.repeat(80), 'x'.repeat(80)],
  ])('%s', (raw, name) => {
    expect(groupNameOf(raw, containsLink)).toEqual({ ok: true, name });
  });

  it.each([
    ['', 'required'],
    [' \n\t ', 'required'],
    ['\u200D', 'required'],
    ['x'.repeat(81), 'too_long'],
    ['abc\u202Edef', 'invalid_format'],
    ['abc\u0000', 'invalid_format'],
    ['Join at example.com/win', 'links_not_allowed'],
    ['https://example.com', 'links_not_allowed'],
  ])('refuses %j as %s', (raw, code) => {
    expect(groupNameOf(raw, containsLink)).toEqual({ ok: false, code });
  });

  it('leaves what a link is to the application', () => {
    expect(groupNameOf('anything', () => true)).toEqual({ ok: false, code: 'links_not_allowed' });
    expect(groupNameOf('example.com', () => false)).toEqual({ ok: true, name: 'example.com' });
  });
});
