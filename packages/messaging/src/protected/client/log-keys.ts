import type { LogKeys, LogProof } from '../types.ts';

/**
 * The keys of the log of keys. This client carries none yet, so the core checks nothing with it: a list
 * counts by its signatures alone, and nobody is told more than that.
 */
export const LOG_KEYS: LogKeys | null = null;

/**
 * A proof beside a list, as the core may have it. One that nothing here can check says nothing, and the
 * core refuses a list that has one: it is left out, whatever the server sends.
 */
export const checkable = (
  proof: LogProof | null,
  keys: LogKeys | null = LOG_KEYS,
): LogProof | null => (keys === null ? null : proof);
