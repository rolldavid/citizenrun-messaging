import type { RosterMember, Uuid } from '../types.ts';
import { isNameless, isShutGroup } from './rows.ts';
import type { ChatOnScreen, ChatRow, GroupRoles, SignedName } from './rows.ts';

// What a screen draws of a private group beside the chat itself, and what it may say about one. Names, pictures
// are the application's: here are account ids alone. The name of a group is signed by those who are in it.

/** What the person of this device has just chosen with a press. Never filled from an answer of the server. */
export type GroupAct =
  /** `name`: what the page of the group called it. It counts only where nobody has signed a name yet. */
  | { do: 'invite'; chat: ChatOnScreen; people: readonly Uuid[]; name?: string }
  /** Another name for the group, by whoever leads. Each device signs it once the room has taken it. */
  | { do: 'rename'; chat: ChatOnScreen; name: string }
  /** Also an invitation that is taken back. */
  | { do: 'remove'; chat: ChatOnScreen; people: readonly Uuid[] }
  | { do: 'role'; chat: ChatOnScreen; person: Uuid; role: 'admin' | 'member' }
  /** The one who led is an admin from then on. */
  | { do: 'handOver'; chat: ChatOnScreen; person: Uuid }
  /**
   * "Join". `name`: of the group, as it stood there: `GroupView.name`, and where that was null the room's.
   * `inviter`: whose name stood there. The yes counts by itself for a group in which one of their devices has signed
   * that very name since this one was let in. `letInBy`: what the page's stand said, null included. Where somebody
   * else stood there by name, the yes is one to them as well, and to nobody else.
   */
  | { do: 'join'; room: Uuid; name: string; inviter: Uuid; letInBy: Uuid | null }
  /** "Not now", and with it the keys of a group that somebody put this person into go from this device. */
  | { do: 'decline'; room: Uuid };

export type GroupView = {
  stand: GroupStand;
  /** Of this person, by the keys. Null before this device is in the group and the person has said yes. */
  role: 'owner' | 'admin' | 'member' | null;
  /** Who leads by the keys. Null as long as `role` is. */
  leads: Uuid | null;
  /** Without the invited. Null as long as `role` is: the page has the room's number then. */
  count: number | null;
  /**
   * What the group is called, signed by those who lead it. This is the one to show, whatever the server calls the
   * room. While `stand` is `invited` or `joining`: as the person in `letInBy` has signed it, and null before they
   * have. Null: no name is signed here that counts. What the server calls the room is its word alone then.
   */
  name: string | null;
};

/** What stands in the place of the message bar, or takes the place of the page. One at a time, in this order. */
export type GroupStand =
  /**
   * The page of the invitation, also for whoever was out and is put in again. Nothing of the group is given out.
   * `letInBy`: whose device has let this one in, or who of those that lead has signed the name of the group where that
   * one has not. Null before anybody did, and where nobody can say. Somebody else than who invited stands on the page
   * by name, also after "Join": it asks once more then, and goes on by itself as soon as a device of whoever invited
   * has signed the name that was on the page. It asks once more as well when the name that is signed is another one
   * than the person has said yes to: `GroupView.name` has it.
   */
  | { is: 'invited'; letInBy: Uuid | null }
  /** This person has left and it is done, or was taken out. What they read until then stays. */
  | { is: 'out'; how: 'left' | 'removed' }
  /** "You are leaving this group." */
  | { is: 'leaving' }
  /** The room has no encrypted group yet: its owner's device begins one (`beginGroup`). For others: `joining`. */
  | { is: 'notBegun' }
  /**
   * The person said yes, and no device of the group has let this one in yet, or nobody can say whose did, or the name
   * of the group is still on its way. It comes by itself.
   */
  | { is: 'joining' }
  /**
   * This device cannot follow the group any more, and waits for a device of whoever leads to take it in again. What
   * was written before stands there, and what is typed waits.
   */
  | { is: 'waiting' }
  /** As many devices as the group can hold are in it. */
  | { is: 'noRoom' }
  /** In the place of the bar. What was typed waits behind it. */
  | { is: 'asked'; question: GroupQuestion }
  /** After a no, where nothing goes on without a yes: "New messages wait for your answer." · Answer */
  | { is: 'unanswered'; question: GroupQuestion }
  /**
   * The bar is open. `declined`: each no that holds up nothing. Somebody stays outside, or keeps the role they had.
   * The questions do not come back by themselves; on the page of the group the row of a person leads to the one
   * that names them.
   */
  | { is: 'open'; declined: readonly GroupQuestion[] };

/** Everything a yes changes, and nothing that is not in here. The reader stands in it as their own account. */
export type GroupQuestion = {
  /** Another one as soon as anything in here is another. */
  key: string;
  /** Null where the lead stays. `now`: by this device. */
  lead: { now: Uuid | null; next: Uuid | null } | null;
  comeIn: readonly Uuid[];
  /** They become admins. Somebody who comes in as one stands in both. */
  admins: readonly Uuid[];
  noAdmins: readonly Uuid[];
  gone: readonly Uuid[];
  /**
   * People of whose devices fewer are known than the group went by. `devices`: those that were not in it and come in
   * again. Empty: none comes back, and one may be missing. `name` only of the person's own devices, else null.
   */
  back: readonly {
    account: Uuid;
    devices: readonly { device: Uuid; name: string | null }[];
  }[];
};

export type GroupPeople = {
  /** False: this device has not read all of them yet. */
  isWhole: boolean;
  people: readonly {
    account: Uuid;
    /** By the keys. Where the room says another role, this one is shown. */
    role: 'owner' | 'admin' | 'member';
    /** "Wants to leave" */
    isLeaving: boolean;
    /** In the room, and none of their devices is in the group yet. */
    isJoining: boolean;
    /** Null: this person is not told. Only those who lead hear of it. */
    isSuspended: boolean | null;
    /** A question about them was answered with no. */
    isDeclined: boolean;
  }[];
  /** For those who lead, else empty. */
  invited: readonly Uuid[];
};

/** Who has which role by the keys, as the row of the chat keeps it. */
export function rolesIn(roster: readonly Pick<RosterMember, 'account' | 'role'>[]): GroupRoles {
  const all = (role: RosterMember['role']): Uuid[] =>
    roster.filter((one) => one.role === role).map(({ account }) => account);
  return { owner: all('owner')[0] ?? null, admins: all('admin'), invited: all('invited') };
}
/** The same after a change. `role` null: somebody who is not in it any more. */
export function rolesAfter(
  { owner, admins, invited }: GroupRoles,
  changes: readonly { account: Uuid; role: RosterMember['role'] | null }[],
): GroupRoles {
  const roles = new Map<Uuid, RosterMember['role'] | null>([
    ...invited.map((one) => [one, 'invited'] as const),
    ...admins.map((one) => [one, 'admin'] as const),
    ...(owner === null ? [] : [[owner, 'owner'] as const]),
    ...changes.map(({ account, role }) => [account, role] as const),
  ]);
  return rolesIn(
    [...roles].flatMap(([account, role]) => (role === null ? [] : [{ account, role }])),
  );
}
export const roleIn = (
  { owner, admins }: GroupRoles,
  account: Uuid,
): NonNullable<GroupView['role']> =>
  account === owner ? 'owner' : admins.includes(account) ? 'admin' : 'member';

/**
 * Who stands on the page of an invitation, and the name of the group by their word: whoever has let this device in,
 * or somebody who leads when that one has signed no name.
 */
export function standsFor({ letInBy = null, signed = [], group }: ChatRow): {
  letInBy: Uuid | null;
  name: string | null;
} {
  const isLed = ({ account }: SignedName): boolean =>
    group !== undefined && roleIn(group, account) !== 'member';
  const by = signed.find(({ account }) => account === letInBy) ?? signed.findLast(isLed);
  return by === undefined ? { letInBy, name: null } : { letInBy: by.account, name: by.name };
}
function standIn(row: ChatRow): GroupStand {
  const { status, waitsForYes, isOutside, isLeaving, isNew, trouble } = row;
  // Whoever has come in again since is asked no more how they went before.
  const isOfBefore = !waitsForYes && (row.leftAt ?? 0) < (row.enteredAt ?? 0);
  const hasLeft = isLeaving === true || (row.leftAt != null && !isOfBefore);
  const out: GroupStand = { is: 'out', how: hasLeft ? 'left' : 'removed' };
  if (isOutside === true || (row.refusedAt ?? null) !== null) return out;
  if (status !== null && waitsForYes) {
    const isAgreed = row.saidYes === true && row.isOther !== true;
    return isAgreed ? { is: 'joining' } : { is: 'invited', letInBy: standsFor(row).letInBy };
  }
  const { asked = null, declined = [] } = row;
  const is = asked?.answer === 'no' ? 'unanswered' : 'asked';
  // A period it does not take says nothing of whether this person is in the group.
  if (asked !== null && asked.period !== null && asked.answer !== 'yes') {
    return { is, question: asked.question };
  }
  if (trouble === 'not_in' && status?.state === 'out') return out;
  if (isLeaving === true) return { is: 'leaving' };
  // One whose keys came to an end here is let in again by a device of whoever leads.
  if (status?.state === 'broken') return { is: 'waiting' };
  if (isNameless(row)) return { is: 'joining' };
  if (status === null && !isNew) return { is: 'joining' };
  // A yes to a period that could not be fetched yet: it comes by itself.
  if (asked !== null && asked.period !== null) return { is: 'joining' };
  if (isNew && row.isRoomOther === true) return { is: 'notBegun' };
  if (asked !== null) return { is, question: asked.question };
  return { is: 'open', declined };
}
/** Of a row that is a group. */
export function groupView(row: ChatRow, self: Uuid): GroupView {
  const { status, group = null, people, isNew } = row;
  // What a group says of itself is no word of whoever invited: the page has what the room says.
  const isIn =
    (status !== null || isNew) && group !== null && !isShutGroup(row) && !isNameless(row);
  const stand = standIn(row);
  const isShut = isShutGroup(row) && stand.is !== 'out';
  return {
    stand,
    role: isIn ? roleIn(group, self) : null,
    leads: isIn ? group.owner : null,
    count: isIn ? people.length : null,
    name: isShut
      ? standsFor(row).name
      : (row.name ?? (isNameless(row) ? null : row.nameBefore) ?? null),
  };
}
