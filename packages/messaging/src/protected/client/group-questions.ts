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

/** In what the room and the keys differ now, as far as the person of this device could end it. */
export type Differs = {
  lead: GroupQuestion['lead'];
  comeIn: readonly Uuid[];
  admins: readonly Uuid[];
  noAdmins: readonly Uuid[];
};
type Kind = 'comeIn' | 'admins' | 'noAdmins';

/** What of a question still holds. Null when nothing is left of it. */
export function stillAsked(question: GroupQuestion, differs: Differs): GroupQuestion | null {
  const left = (kind: Kind): readonly Uuid[] =>
    question[kind].filter((one) => differs[kind].includes(one));
  const isLed = question.lead?.next === differs.lead?.next;
  const now = questionOf({
    ...question,
    lead: isLed ? question.lead : null,
    ...{ comeIn: left('comeIn'), admins: left('admins'), noAdmins: left('noAdmins') },
  });
  return now?.key === question.key ? question : now;
}
/**
 * The question of a room, without what was answered with no. One thing at a time, for a no is to all of it: who
 * leads, then who comes in, then the roles.
 */
export function questionOfRoom(
  differs: Differs,
  declined: readonly GroupQuestion[],
): GroupQuestion | null {
  const open = (kind: Kind): Uuid[] => {
    const isNo = new Set(declined.flatMap((one) => one[kind]));
    return differs[kind].filter((one) => !isNo.has(one));
  };
  const isLeadOpen = !declined.some(({ lead }) => lead !== null);
  return (
    questionOf({ lead: isLeadOpen ? differs.lead : null }) ??
    questionOf({ comeIn: open('comeIn') }) ??
    questionOf({ admins: open('admins'), noAdmins: open('noAdmins') })
  );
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
