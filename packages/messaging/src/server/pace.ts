import { CHATS_REFRESH_SECONDS } from '../rooms/limits.ts';

// How often an open app asks for the list of chats and its badges. While this process answers few of
// those questions it is the least time; above that the time grows with their number, so the questions
// of many apps never add up to more than the server can take.

/** Questions a second one process answers at the least interval. */
const CALM_PER_SECOND = 20;
const WINDOW_MS = 60_000;

/** Counts one question and says in how many seconds the next one may come. */
export type Pace = (now: Date) => number;

/** The pace of one process. */
export function createPace(): Pace {
  let pace: { start: number; count: number; previous: number } | null = null;
  return (now) => {
    const at = now.getTime();
    if (pace === null || at - pace.start >= 2 * WINDOW_MS || at < pace.start) {
      pace = { start: at, count: 0, previous: 0 };
    } else if (at - pace.start >= WINDOW_MS) {
      pace.start += WINDOW_MS;
      pace.previous = pace.count;
      pace.count = 0;
    }
    pace.count += 1;
    const busiest = Math.max(pace.previous, pace.count) / (WINDOW_MS / 1000);
    const { least, most } = CHATS_REFRESH_SECONDS;
    return Math.min(most, Math.max(least, Math.ceil((least * busiest) / CALM_PER_SECOND)));
  };
}
