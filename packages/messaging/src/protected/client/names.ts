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
/** As the log has it. */
export const plainHandle = (handle: string): string =>
  handle.trim().replace(/^@/, '').toLowerCase();
/**
 * Whether this device knows another account under the same handle, now or when it was first shown. A
 * handle belongs to one account, so one of the two is not who it seems to be, or has taken it over.
 */
export async function isAlsoNamed(kept: Kept, account: Uuid): Promise<boolean> {
  const own = await namesOf(kept, account);
  if (own === null) return false;
  const mine = [own.first, own.now].map(({ handle }) => plainHandle(handle));
  for (const { key, value } of await kept.list('notes', GROUP)) {
    if (key === keyOf(account)) continue;
    const { first, now } = value as NamesView;
    if ([first, now].some(({ handle }) => mine.includes(plainHandle(handle)))) return true;
  }
  return false;
}
export const namesOf = (kept: Pick<Kept, 'get'>, account: Uuid): Promise<NamesView | null> =>
  kept.get('notes', keyOf(account)) as Promise<NamesView | null>;
