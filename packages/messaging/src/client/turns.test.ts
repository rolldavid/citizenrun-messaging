import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefusalOf } from './host.ts';
import { busyFor, pressed, whenFree } from './turns.ts';

class Refused extends Error {
  readonly code: string;
  readonly retryAfterSeconds: number | null;
  constructor(code: string, retryAfterSeconds: number | null = null) {
    super(code);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const refusalOf: RefusalOf = (error) =>
  error instanceof Refused
    ? { code: error.code, fields: {}, retryAfterSeconds: error.retryAfterSeconds }
    : null;

let session = 1;

function press(ask: () => Promise<string>): Promise<string> {
  const own = session;
  return pressed(ask, () => own === session, refusalOf);
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** What came of a press, as far as the caller was told. */
function follow(asked: Promise<string>): { told: string[] } {
  const seen = { told: [] as string[] };
  asked.then(
    (answer) => seen.told.push(answer),
    () => seen.told.push('refused'),
  );
  return seen;
}

describe('what a person pressed', () => {
  it('answers, or says that it was refused', async () => {
    const done = follow(press(() => Promise.resolve('made')));
    const refused = follow(press(() => Promise.reject(new Refused('group_full'))));
    await vi.runAllTimersAsync();
    expect([done.told, refused.told]).toEqual([['made'], ['refused']]);
  });

  it('waits for its turn where many ask at once', async () => {
    const ask = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Refused('unavailable', 2))
      .mockResolvedValue('made');
    const seen = follow(press(ask));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(seen.told).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen.told).toEqual(['made']);
  });

  it('tells nobody once that person has signed out, and asks no more', async () => {
    const answers = [
      () => Promise.resolve('made'),
      () => Promise.reject(new Refused('group_full')),
      () => Promise.reject(new Refused('unavailable', 2)),
    ];
    for (const answer of answers) {
      const ask = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return answer();
      });
      const seen = follow(press(ask));
      session += 1;
      await vi.runAllTimersAsync();
      expect(seen.told).toEqual([]);
      expect(ask).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a turn', () => {
  const busy = (retryAfterSeconds: number | null, code = 'unavailable') => ({
    code,
    fields: {},
    retryAfterSeconds,
  });

  it('is waited for as long as the server says, and no other answer is', () => {
    expect(busyFor(busy(2))).toBe(2_000);
    expect(busyFor(busy(0))).toBe(1_000);
    expect(busyFor(busy(30))).toBe(30_000);
    expect(busyFor(busy(31))).toBeNull();
    expect(busyFor(busy(null))).toBeNull();
    expect(busyFor(busy(2, 'rate_limited'))).toBeNull();
    expect(busyFor(null)).toBeNull();
  });

  it('is asked for eight times, and then the room counts as out of reach', async () => {
    const ask = vi.fn(() => Promise.reject<string>(new Refused('unavailable', 1)));
    const seen = follow(whenFree(ask, () => true, refusalOf));
    await vi.advanceTimersByTimeAsync(6_900);
    expect([ask.mock.calls.length, seen.told]).toEqual([7, []]);
    await vi.advanceTimersByTimeAsync(200);
    expect([ask.mock.calls.length, seen.told]).toEqual([8, ['refused']]);
  });
});
