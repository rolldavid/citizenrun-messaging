import type { UnixSeconds } from '../types.ts';

// The number of a chat's next period. It is one more than the one this device knows, unless the server says that
// it was put back to an earlier day: then it names a number above every one it ever gave. It makes that from the
// chat's own number, or from the seconds since a day on which there were no chats yet.

/** The first of January 2026, in seconds. */
const NUMBERS_SINCE = 1_767_225_600;
/** So far above the lowest one the server takes a number. */
const AHEAD = 1_000;
/** For a clock that is wrong, here or there. */
const CLOCK_OFF = 86_400;

/**
 * `own`: of the period this device knows, 0 for none. `lowest`: what the server names after it was put back.
 * `named`: of the period it has now, when it has refused this device's own next one.
 * Null: the lowest is above any an honest server makes. With such a number the chat could come to its last one,
 * so nothing begins; a number that is only too early for this device's clock is right a little later.
 */
export function numberOfNext(given: {
  own: number;
  lowest: number | null;
  named: number | null;
  now: UnixSeconds;
}): number | null {
  const { own, lowest, named, now } = given;
  const highest = Math.max(own, now - NUMBERS_SINCE + CLOCK_OFF) + AHEAD;
  if (lowest !== null && lowest > highest) return null;
  const isHonest = named !== null && named < highest;
  return Math.max(own + 1, lowest ?? 0, isHonest ? named + 1 : 0);
}
