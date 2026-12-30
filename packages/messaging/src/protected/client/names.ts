import type { UnixSeconds, Uuid } from '../types.ts';
import type { Kept, Move } from './kept.ts';

// Which name and handle belong to an account is the server's word. The first ones this device was shown
// stay, so that a person can be told when they are others.

export type NameOfPerson = { handle: string; name: string };
export type NamesView = {
  /** As this device was first shown them. */
  first: NameOfPerson;
  now: NameOfPerson;
  /** Since when they are not the first ones. Null while they are. */
  changedAt: UnixSeconds | null;
};
const GROUP = 'names';
const keyOf = (account: Uuid): string => `${GROUP}/${account}`;
const isSame = (one: NameOfPerson, two: NameOfPerson): boolean =>
  one.handle === two.handle && one.name === two.name;

export async function noteNames(
  move: Move,
  people: readonly (NameOfPerson & { account: Uuid })[],
  at: UnixSeconds,
): Promise<void> {
  for (const { account, handle, name } of people) {
    const now = { handle, name };
    const known = (await move.get('notes', keyOf(account))) as NamesView | null;
    if (known !== null && isSame(known.now, now)) continue;
    const first = known?.first ?? now;
    const names: NamesView = { first, now, changedAt: isSame(first, now) ? null : at };
    move.put('notes', keyOf(account), GROUP, 0, names);
  }
}
export const namesOf = (kept: Kept, account: Uuid): Promise<NamesView | null> =>
  kept.get('notes', keyOf(account)) as Promise<NamesView | null>;
