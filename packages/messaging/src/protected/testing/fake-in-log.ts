import { PROTECTED_LIMITS, type ListInLog, type LogSays, type UnixSeconds } from '../types.ts';

// What the log of keys says of the list and the handle of one person, as the core of tests remembers it. The same
// rules as in `in_log.rs` of the real one.

/** By the clock of this device. `isOver`: it took a day, and enough misses some hours apart. */
type Doubt = { since: UnixSeconds; count: number; countedAt: UnixSeconds; isOver: boolean };

export type InLog = {
  /** When the log last named the list, and up to which entry. */
  agreed: { at: UnixSeconds; number: number } | null;
  doubt: Doubt | null;
  /** The identity the doubt is about. */
  doubted: string | null;
  /** The doubt about one that went again before the log had named it. The next one goes on with it. */
  unnamed: Doubt | null;
  /** The log names an entry that the server does not show, or another one. */
  isOther: boolean;
  /** The log signed two states of one epoch. Nothing that comes after takes that back. */
  isSplit: boolean;
  /** Null where nobody asked for the handle, as of the people of a group. */
  handle: OfHandle | null;
};
type OfHandle = {
  /** The one that was asked for last, in lower case. */
  of: string;
  isAgreed: boolean;
  doubt: Doubt | null;
  /** As of the list: what the doubt is about, and the doubt about one that went again before it was named. */
  doubted: string | null;
  unnamed: Doubt | null;
};
export const nothingInLog = (): InLog => ({
  agreed: null,
  doubt: null,
  doubted: null,
  unnamed: null,
  isOther: false,
  isSplit: false,
  handle: null,
});

const DAY = 86_400;
/** One that was laid aside, unless it is long over: then it says nothing of whoever begins anew today. */
const ofLate = (unnamed: Doubt | null, now: UnixSeconds): Doubt | null =>
  unnamed !== null && Math.abs(now - unnamed.countedAt) <= PROTECTED_LIMITS.logDoubtKeptSeconds
    ? unnamed
    : null;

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

export function agree(log: InLog, identity: string, number: number, now: UnixSeconds): void {
  if (log.doubt !== null && log.doubted !== identity) log.unnamed = log.doubt;
  Object.assign(log, { agreed: { at: now, number }, doubt: null, doubted: null, isOther: false });
}
/** The log stands behind the list: for a day that is only late. */
export function isLate(log: InLog, identity: string, now: UnixSeconds): void {
  log.isOther = false;
  isUnnamed(log, identity, now);
}
/** It names an identity of before, or nobody. Late for a day as well, and no answer to what it said before. */
export function isUnnamed(log: InLog, identity: string, now: UnixSeconds): void {
  log.doubt = missed(log.doubt, now);
  log.doubted = identity;
}
/** The list of another identity. What the log said was of the one before. */
export function isNewIdentity(log: InLog, now: UnixSeconds): void {
  log.agreed = null;
  log.doubt ??= ofLate(log.unnamed, now);
  log.unnamed = null;
}
/** What the log said of another handle is no answer about this one. */
export function wantHandle(log: InLog, name: string, now: UnixSeconds): OfHandle {
  const of = name.toLowerCase();
  const known = log.handle;
  if (known?.of === of) return known;
  const doubt = known?.doubt ?? ofLate(known?.unnamed ?? null, now);
  const unnamed = known?.doubt == null ? null : known.unnamed;
  const handle = { of, isAgreed: false, doubt, doubted: known?.doubted ?? null, unnamed };
  log.handle = handle;
  return handle;
}
export function answerHandle(log: InLog, name: string, isTheirs: boolean, now: UnixSeconds): void {
  const handle = wantHandle(log, name, now);
  if (!isTheirs) {
    handle.isAgreed = false;
    missedHandle(log, now);
    return;
  }
  const isOfAnother = handle.doubt !== null && handle.doubted !== handle.of;
  const unnamed = isOfAnother ? handle.doubt : handle.unnamed;
  Object.assign(handle, { isAgreed: true, doubt: null, doubted: null, unnamed });
}
export function missedHandle(log: InLog, now: UnixSeconds): void {
  if (log.handle?.isAgreed !== false) return;
  log.handle.doubt = missed(log.handle.doubt, now);
  log.handle.doubted = log.handle.of;
}
