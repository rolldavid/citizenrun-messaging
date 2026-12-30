import { describe, expect, it } from 'vitest';
import { CHATS_REFRESH_SECONDS } from '../rooms/limits.ts';
import { createPace } from './pace.ts';

const START = Date.parse('2027-03-01T12:00:00.000Z');
const at = (ms: number) => new Date(START + ms);

/** Asks so many times at one moment; the last answer. */
function ask(pace: ReturnType<typeof createPace>, times: number, ms: number): number {
  let seconds = 0;
  for (let n = 0; n < times; n += 1) {
    seconds = pace(at(ms));
  }
  return seconds;
}

describe('how often an app asks again', () => {
  it('is the least time while few ask, and grows with their number up to the most', () => {
    const pace = createPace();
    // Twenty a second are answered at the least interval.
    expect(ask(pace, 1_200, 0)).toBe(CHATS_REFRESH_SECONDS.least);
    expect(ask(pace, 1_200, 0)).toBe(2 * CHATS_REFRESH_SECONDS.least);
    expect(ask(pace, 20_000, 0)).toBe(CHATS_REFRESH_SECONDS.most);
  });

  it('remembers the minute before, and no longer', () => {
    const pace = createPace();
    ask(pace, 2_400, 0);
    expect(pace(at(60_000))).toBe(2 * CHATS_REFRESH_SECONDS.least);
    expect(pace(at(120_000))).toBe(CHATS_REFRESH_SECONDS.least);
    ask(pace, 2_400, 120_000);
    expect(pace(at(500_000))).toBe(CHATS_REFRESH_SECONDS.least);
  });

  it('starts anew when the clock went back, and is each process its own', () => {
    const pace = createPace();
    ask(pace, 2_400, 0);
    expect(createPace()(at(0))).toBe(CHATS_REFRESH_SECONDS.least);
    expect(pace(at(-1))).toBe(CHATS_REFRESH_SECONDS.least);
  });
});
