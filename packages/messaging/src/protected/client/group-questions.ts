import type { Hash, OfferedPeriod, RosterMember, Uuid } from '../types.ts';
import type { GroupQuestion } from './group-views.ts';

// What a group asks the person: everything a yes changes, and nothing that is not in it. Where a question comes
// from the room, the server says it and no device has signed it. Where it comes with a period, somebody's device
// has signed one that does not follow from what is known here.

/** The question that is open, or was answered where nothing goes on without a yes. */
export type GroupAsked = {
  question: GroupQuestion;
  /** The period that was refused, and the core's own word for what is in it. Null: the room asks. */
  period: { hash: Hash; place: number; period: number } | null;
  answer: 'yes' | 'no' | null;
};

const NOTHING: Omit<GroupQuestion, 'key'> = {
  lead: null,
  comeIn: [],
  admins: [],
  noAdmins: [],
  gone: [],
  back: [],
};
/** Null when it names nothing that changes: then nobody could say what the answer is to. */
export function questionOf(given: Partial<Omit<GroupQuestion, 'key'>>): GroupQuestion | null {
  const all = { ...NOTHING, ...given };
  const { lead, comeIn, admins, noAdmins, gone, back } = all;
  const named = [comeIn, admins, noAdmins, gone, back];
  if (lead === null && named.every(({ length }) => length === 0)) return null;
  // Compared as a whole and told to nobody, so it is the content itself and no short name of it.
  return { ...all, key: JSON.stringify([lead, ...named]) };
}

/** What of a question still holds, by who stands in the room. Null when nothing is left of it. */
export function withoutGone(
  question: GroupQuestion,
  isOpen: (account: Uuid) => boolean,
): GroupQuestion | null {
  const comeIn = question.comeIn.filter(isOpen);
  return comeIn.length === question.comeIn.length ? question : questionOf({ ...question, comeIn });
}

/** `roster`: of the group as this device knows it. `names`: of the person's own devices. */
export function questionOfPeriod(
  offered: OfferedPeriod,
  roster: readonly Pick<RosterMember, 'account' | 'role'>[],
  self: Uuid,
  names: ReadonlyMap<Uuid, string>,
): GroupQuestion | null {
  const { leadsAsOffered: next, leadsByKeys: now, changes, fallsBack } = offered;
  // Nobody would lead it. That is no group a person could say yes to.
  if (next === null) return null;
  const before = new Map(roster.map(({ account, role }) => [account, role]));
  const comeIn: Uuid[] = [];
  const admins: Uuid[] = [];
  const noAdmins: Uuid[] = [];
  const gone: Uuid[] = [];
  for (const { account, role } of changes) {
    const was = before.get(account);
    if (role === null) {
      gone.push(account);
      continue;
    }
    // Somebody whose role is the same has gone and come again, which this device did not hear.
    const isNew = was === undefined || was === 'invited' || was === role;
    if (isNew) comeIn.push(account);
    if (role === 'admin' && was !== 'admin' && was !== 'owner') admins.push(account);
    if (role === 'member' && (was === 'admin' || was === 'owner')) noAdmins.push(account);
  }
  return questionOf({
    lead: next === now ? null : { now, next },
    ...{ comeIn, admins, noAdmins, gone },
    back: fallsBack.map(({ account, devices }) => ({
      account,
      devices: devices.map(({ device }) => ({
        device,
        name: account === self ? (names.get(device) ?? null) : null,
      })),
    })),
  });
}
