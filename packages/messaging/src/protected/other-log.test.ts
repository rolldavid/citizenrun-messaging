import { describe, expect, it } from 'vitest';

import { isOtherLogSaid, type LogWord } from './other-log.ts';

const NOW = 1_800_000_000;
const HOUR = 3_600;
const word = (person: number, isOther: boolean, hoursAgo = 1): LogWord => ({
  account: `00000000-0000-4000-8000-00000000000${String(person)}`,
  at: NOW - hoursAgo * HOUR,
  isOther,
});

describe('several people of a group name another log', () => {
  it('needs three people in a large group, however often one of them says it', () => {
    const others = [word(1, true), word(1, true, 2), word(1, true, 3), word(2, true)];
    expect(isOtherLogSaid(1_000, others, NOW)).toBe(false);
    expect(isOtherLogSaid(1_000, [...others, word(3, true), word(4, false)], NOW)).toBe(true);
  });

  it('counts the newest word of a person, and none that is a week old', () => {
    const two = [word(1, true), word(2, true)];
    expect(isOtherLogSaid(1_000, [...two, word(3, true, 5), word(3, false, 2)], NOW)).toBe(false);
    expect(isOtherLogSaid(1_000, [...two, word(3, true, 7 * 24)], NOW)).toBe(false);
    expect(isOtherLogSaid(1_000, [...two, word(3, true, 6 * 24)], NOW)).toBe(true);
  });

  it('needs everybody who wrote in the last day in a small group', () => {
    expect(isOtherLogSaid(5, [word(1, true), word(2, true)], NOW)).toBe(true);
    expect(isOtherLogSaid(6, [word(1, true), word(2, true)], NOW)).toBe(false);
    expect(isOtherLogSaid(5, [word(1, true), word(2, false)], NOW)).toBe(false);
    expect(isOtherLogSaid(5, [word(1, true), word(2, false, 24)], NOW)).toBe(true);
    expect(isOtherLogSaid(5, [word(1, true, 24)], NOW)).toBe(false);
    expect(isOtherLogSaid(5, [], NOW)).toBe(false);
  });
});
