// Who is in a group, and what the viewer may do about each of them.

export type GroupRole = 'owner' | 'admin' | 'member';

/** A member is named by `ref`, never by an account. */
export type GroupMember<Person> = {
  ref: string;
  /** Null for a person who is hidden from the viewer. */
  user: Person | null;
  role: GroupRole;
};

export type GroupPerson<Person> = GroupMember<Person> & {
  isViewer: boolean;
  can: { setRole: boolean; makeOwner: boolean; remove: boolean };
};

const RANK: Readonly<Record<GroupRole, number>> = { owner: 0, admin: 1, member: 2 };

/**
 * Who is in the group, those who run it first, each with what the viewer may do. The server decides
 * by the same rules: the owner names admins and the next owner, and an admin removes members alone.
 */
export function groupPeople<Person extends { id: string }>(
  members: readonly GroupMember<Person>[],
  viewer: { id: string | null; role: GroupRole },
): GroupPerson<Person>[] {
  const isOwner = viewer.role === 'owner';
  return members
    .map(({ ref, user, role }): GroupPerson<Person> => {
      const isViewer = user !== null && user.id === viewer.id;
      const isUnderOwner = isOwner && !isViewer && role !== 'owner';
      return {
        ref,
        user,
        role,
        isViewer,
        can: {
          setRole: isUnderOwner,
          // Nobody hands a group to a person they cannot see.
          makeOwner: isUnderOwner && user !== null,
          remove: isUnderOwner || (viewer.role === 'admin' && !isViewer && role === 'member'),
        },
      };
    })
    .sort((a, b) => RANK[a.role] - RANK[b.role]);
}

export function canChange({ can }: Pick<GroupPerson<never>, 'can'>): boolean {
  return can.setRole || can.makeOwner || can.remove;
}
