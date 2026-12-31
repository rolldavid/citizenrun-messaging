// What one request may have, as it comes in: JSON, in which bytes are a third longer. The application
// refuses a longer one before it reads it. `real-sizes.checks.test.ts` holds what the real core makes
// for the largest group against these numbers.

export const REQUEST_BYTES = {
  /** A start, a period or a change in a chat of two, and in most groups. */
  usual: 640 * 1024,
  /**
   * The same in the largest group: up to 3,000 devices at once, or keys for each of them. Only for whoever
   * is signed in, only with its length said before, and few at once.
   */
  largest: 8 * 1024 * 1024,
  /** Pieces of a tree that go ahead of a change: a megabyte of them. */
  trees: 1_536 * 1024,
} as const;
