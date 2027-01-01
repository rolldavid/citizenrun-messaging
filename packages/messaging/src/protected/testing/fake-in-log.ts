import { PROTECTED_LIMITS, type ListInLog, type LogSays, type UnixSeconds } from '../types.ts';

// What the log of keys says of the list and the handle of one person, as the core of tests remembers it. The same
// rules as in `in_log.rs` of the real one.

/** By the clock of this device. `isOver`: it took a day, and enough misses some hours apart. */
type Doubt = { since: UnixSeconds; count: number; countedAt: UnixSeconds; isOver: boolean };

export type InLog = {
  /** When the log last named the list, and up to which entry. */
  agreed: { at: UnixSeconds; number: number } | null;
  doubt: Doubt | null;
  /** The log names an entry that the server does not show, or another one. */
  isOther: boolean;
  /** The log signed two states of one epoch. Nothing that comes after takes that back. */
  isSplit: boolean;
  /** Null where nobody asked for the handle, as of the people of a group. */
  handle: { isAgreed: boolean; doubt: Doubt | null } | null;
};
export const nothingInLog = (): InLog => ({
  agreed: null,
  doubt: null,
  isOther: false,
  isSplit: false,
  handle: null,
});

const DAY = 86_400;

export function missed(doubt: Doubt | null, now: UnixSeconds): Doubt {
  if (doubt?.isOver === true) return doubt;
  // A clock that was ahead counts nothing.
  if (doubt === null || now < doubt.countedAt) {
    return { since: now, count: 1, countedAt: now, isOver: false };
  }
  const isCounted = now - doubt.countedAt >= PROTECTED_LIMITS.logMissApartSeconds;
  const count = doubt.count + (isCounted ? 1 : 0);
  return {
    since: doubt.since,
    count,
    countedAt: isCounted ? now : doubt.countedAt,
    isOver: count >= PROTECTED_LIMITS.logMisses && now - doubt.since >= DAY,
  };
}

/** `number`: the newest entry of the list this device goes by. */
export function saysOf(log: InLog, number: number): LogSays {
  if (log.isOther || log.isSplit || log.doubt?.isOver || log.handle?.doubt?.isOver) {
    return 'differs';
  }
  const isNamed = log.agreed?.number === number;
  return isNamed && log.doubt === null && log.handle?.isAgreed !== false ? 'agrees' : 'silent';
}

export function viewInLog(log: InLog, number: number): ListInLog {
  const misses = [log.doubt, log.handle?.doubt ?? null].flatMap((one) =>
    one === null ? [] : [one.countedAt],
  );
  return {
    says: saysOf(log, number),
    agreedAt: log.agreed?.at ?? null,
    missedAt: misses.length === 0 ? null : Math.max(...misses),
    isHandleOpen: log.handle?.isAgreed === false,
  };
}

export function agree(log: InLog, number: number, now: UnixSeconds): void {
  Object.assign(log, { agreed: { at: now, number }, doubt: null, isOther: false });
}
/** The log stands behind the list, or names an identity of before: for a day that is only late. */
export function isLate(log: InLog, now: UnixSeconds): void {
  log.isOther = false;
  log.doubt = missed(log.doubt, now);
}
export function answerHandle(log: InLog, isTheirs: boolean, now: UnixSeconds): void {
  log.handle ??= { isAgreed: false, doubt: null };
  if (isTheirs) log.handle = { isAgreed: true, doubt: null };
  else missedHandle(log, now);
}
export function missedHandle(log: InLog, now: UnixSeconds): void {
  if (log.handle?.isAgreed === false) log.handle.doubt = missed(log.handle.doubt, now);
}
