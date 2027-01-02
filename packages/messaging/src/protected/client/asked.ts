import type { UnixSeconds, Uuid } from '../types.ts';
import type { Kept, Move } from './kept.ts';

// When the log of keys was asked about somebody, and what this device still waits for.

/** When somebody was asked for last, and what is known of the handle. */
export type Asked = {
  at: UnixSeconds;
  /** Questions in a row that confirmed nothing. */
  doubts: number;
  /** The handle the log has under this account, in lower case. */
  handle: string | null;
  /** One the server named in place of the one on the screen. This device took it over once. */
  told: string | null;
  /** When this person first wrote in a group since then. Absent, or null: not since. */
  wroteAt?: UnixSeconds | null;
  /** When the questions in a row that confirmed nothing began. Absent, or null: the last one did. */
  vainSince?: UnixSeconds | null;
};
const NOBODY: Asked = { at: 0, doubts: 0, handle: null, told: null };
/** This device has made the first list of the account, and the log has not yet said whether there was one before. */
export const BEGUN = 'log/begun';
const GROUP = 'log/asked';
const keyOf = (account: Uuid): string => `${GROUP}/${account}`;

export const askedOf = async (from: Pick<Kept, 'get'>, account: Uuid): Promise<Asked> =>
  ((await from.get('notes', keyOf(account))) as Asked | null) ?? NOBODY;
/** Somebody in a group has written: they are among the first to be held against the log again. */
export async function noteWriter(move: Move, account: Uuid, at: UnixSeconds): Promise<void> {
  const asked = await askedOf(move, account);
  if (asked.wroteAt == null) putAsked(move, account, { ...asked, wroteAt: at });
}
/** A question that gave nothing of this person is one as well. */
export async function noteInVain(move: Move, account: Uuid, now: UnixSeconds): Promise<void> {
  const asked = await askedOf(move, account);
  const vainSince = asked.vainSince ?? now;
  putAsked(move, account, {
    ...asked,
    at: now,
    doubts: asked.doubts + 1,
    vainSince,
    wroteAt: null,
  });
}
export const putAsked = (move: Move, account: Uuid, asked: Asked): void => {
  move.put('notes', keyOf(account), GROUP, 0, asked);
};
