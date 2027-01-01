import { describe, expect, it } from 'vitest';
import { numberOfNext } from './periods.ts';

describe('the number of the next period', () => {
  const now = Date.UTC(2027, 0, 1) / 1_000;
  const since = now - Date.UTC(2026, 0, 1) / 1_000;
  const next = (own: number, lowest: number | null = null, named: number | null = null) =>
    numberOfNext({ own, lowest, named, now });

  it('is one more, or what the server names after it was put back', () => {
    expect([next(0), next(4), next(4, 9), next(4, 3)]).toEqual([1, 5, 9, 5]);
    expect(next(4, since)).toBe(since);
    expect(next(4, since + 86_400)).toBe(since + 86_400);
    // A chat that was put back before goes on from where it is.
    expect(next(since + 5_000_000, since + 5_000_001)).toBe(since + 5_000_001);
  });
  it('goes behind the one that is there, after a no', () => {
    expect([next(1, null, 2), next(3, null, 2), next(1, 9, 4)]).toEqual([3, 4, 9]);
  });
  it('is none that no honest server makes', () => {
    expect(next(4, since + 90_000)).toBeNull();
    expect(next(4, Number.MAX_SAFE_INTEGER)).toBeNull();
    expect(next(4, null, Number.MAX_SAFE_INTEGER)).toBe(5);
  });
});
