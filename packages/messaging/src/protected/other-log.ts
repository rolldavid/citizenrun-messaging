import type { UnixSeconds, Uuid } from './types.ts';

// In a group one person who names another root of the log stops nobody. When several do, the likelier
// cause is a server that shows two logs, and the device says so for the whole group.

/** The rule, as the sheet has it. */
export const OTHER_LOG = {
  /** So many people whose newest word is another root are enough in every group. */
  people: 3,
  /** In a group of up to so many people, the own person among them, all who wrote in the last day. */
  smallGroup: 5,
  daySeconds: 86_400,
  /** Older words no longer count. */
  wordSeconds: 7 * 86_400,
} as const;

/** One for each person other than the own one: their newest text that named a state. */
export type LogWord = {
  account: Uuid;
  at: UnixSeconds;
  /**
   * `log_split` on the text, a name in the `split` of `settle`, or a state the server has not settled
   * within `namedStateSeconds`.
   */
  isOther: boolean;
};

/** `people` counts the members of the group with the own one. */
export function isOtherLogSaid(
  people: number,
  words: readonly LogWord[],
  now: UnixSeconds,
): boolean {
  const newest = new Map<Uuid, LogWord>();
  for (const word of words) {
    const before = newest.get(word.account);
    if (before === undefined || word.at >= before.at) newest.set(word.account, word);
  }
  const since = (seconds: number): LogWord[] =>
    [...newest.values()].filter(({ at }) => at > now - seconds);
  if (since(OTHER_LOG.wordSeconds).filter(({ isOther }) => isOther).length >= OTHER_LOG.people) {
    return true;
  }
  const today = since(OTHER_LOG.daySeconds);
  return (
    people <= OTHER_LOG.smallGroup && today.length > 0 && today.every(({ isOther }) => isOther)
  );
}
