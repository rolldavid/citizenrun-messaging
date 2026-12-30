import type { Refusal, RefusalOf } from './host.ts';

const SECOND_MS = 1_000;
/** A wait longer than this is no crowd: the caller says what went wrong. */
const LONGEST_WAIT_MS = 30_000;
/** How often something is asked before the room counts as out of reach. */
const TURNS = 8;

/**
 * How long a room that many ask at once wants to be left alone; null for any other answer. The
 * server spreads the wait itself, so that all do not come back together.
 */
export function busyFor(refusal: Refusal | null): number | null {
  if (refusal?.code !== 'unavailable') return null;
  const seconds = refusal.retryAfterSeconds;
  if (seconds === null || seconds * SECOND_MS > LONGEST_WAIT_MS) return null;
  return Math.max(1, seconds) * SECOND_MS;
}

/**
 * Asks until it is this one's turn. What asks sees one answer that takes a little longer, never the
 * refusals between. `isWanted` ends it: a screen that closed, or a person who signed out, asks no
 * more.
 */
export async function whenFree<T>(
  ask: () => Promise<T>,
  isWanted: () => boolean,
  refusalOf: RefusalOf,
): Promise<T> {
  for (let turn = 1; ; turn += 1) {
    try {
      return await ask();
    } catch (error) {
      const wait = busyFor(refusalOf(error));
      if (wait === null || turn === TURNS) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!isWanted()) throw error;
    }
  }
}

/**
 * Does what a person pressed, when it is its turn. Once that person has signed out it is not asked
 * again, and its answer reaches nobody: the next person on the device sees nothing of it.
 * `isLive` was held as it was pressed.
 */
export async function pressed<T>(
  ask: () => Promise<T>,
  isLive: () => boolean,
  refusalOf: RefusalOf,
): Promise<T> {
  const forNobody = new Promise<never>(() => undefined);
  try {
    const answer = await whenFree(ask, isLive, refusalOf);
    return isLive() ? answer : await forNobody;
  } catch (error) {
    if (!isLive()) return forNobody;
    throw error;
  }
}
