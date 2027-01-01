import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DeviceRef, Role, Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { shownAsOpen } from '../store/groups.ts';
import { timestamptz as at } from '../store/params.ts';
import { idArray } from '../store/sql.ts';
import type { RosterPerson } from './host.ts';
import type { Queue } from './queues.ts';

// Who is in a group and as what, as the keys of its devices have it: the roster that came with the last
// change of people or roles. The room says who belongs into the group; this says what the devices know of
// it, and `since` who follows its last owner. A roster is what whoever sent it claims: a claim against the
// room is stopped here. The rest only the devices can see.

/** Somebody in the last roster, in the room, or named by a new roster. */
type Known = {
  account: Uuid;
  /** In the last roster; null for somebody who was not in it. */
  role: Role | null;
  since: number | null;
  /** In the room now; `invited` while an invitation looks open. */
  place: Role | null;
  /** The account is neither suspended nor being closed. */
  isActive: boolean;
  /** Nobody has this id any more. */
  isGone: boolean;
  /** Others can bring this person in: there is a device, and a package of it. */
  canCome: boolean;
};

async function readKnown(
  tx: Tx,
  { id, roomId }: Pick<Queue, 'id' | 'roomId'>,
  named: readonly Uuid[],
  now: Date,
): Promise<Map<Uuid, Known>> {
  const [q, room] = [sql`${id}::uuid`, sql`${roomId}::uuid`];
  // index: chat_people_pkey, room_members_room, room_members_pkey, room_invitations_room, users_pkey,
  // chat_identities_current, chat_devices_account, chat_key_packages_next
  const rows = await tx.execute<Known>(
    sql`select one.id as account, last.role, last.since::float8 as since,
               case when m.role is not null then m.role
                    when exists (select 1 from room_invitations i
                                 where i.room_id = ${room} and i.invitee_id = one.id
                                   and ${shownAsOpen(now)}) then 'invited' end as place,
               coalesce(u.status = 'active', false) as "isActive", u.id is null as "isGone",
               exists (select 1 from chat_identities i
                       join chat_devices d on d.account_id = i.account_id and d.status = 'active'
                       join chat_key_packages k on k.device_id = d.id and k.expires_at > ${at(now)}
                       where i.account_id = one.id and i.state = 'current') as "canCome"
        from (select account_id as id from chat_people where queue_id = ${q} and role is not null
              union select user_id from room_members where room_id = ${room} and status = 'active'
              union select id from unnest(${idArray(named)}) given (id)) one
        left join chat_people last
          on last.queue_id = ${q} and last.account_id = one.id and last.role is not null
        left join room_members m
          on m.room_id = ${room} and m.user_id = one.id and m.status = 'active'
        left join users u on u.id = one.id`,
    'objects',
  );
  return new Map(rows.map((row) => [row.account, row]));
}

/** The accounts with a device inside a held group, and whether one stays once these are gone. */
async function readInside(
  tx: Tx,
  queueId: string,
  removed: readonly DeviceRef[],
): Promise<Map<Uuid, boolean>> {
  // index: chat_cursors_pkey, chat_devices_pkey
  const rows = await tx.execute<{ id: string; stays: boolean }>(
    sql`select d.account_id as id,
               bool_or(k.device_id <> all(${idArray(removed.map(({ device }) => device))})) as stays
        from chat_cursors k join chat_devices d on d.id = k.device_id
        where k.queue_id = ${queueId}::uuid and k.status = 'active'
        group by d.account_id`,
    'objects',
  );
  return new Map(rows.map(({ id, stays }) => [id, stays]));
}

/**
 * The book after a roster: since which change each person has their role. The server reads no number, not
 * even the owner's. It counts by the steps of the core: whoever gets a role has the highest number there
 * was and one more, all of one change the same, and keeps it while the role stays. `counts`: whether this
 * roster gives the person a new role; if not, what the book has of them stays.
 */
function countRoles(
  book: readonly RosterPerson[],
  after: readonly { account: Uuid; role: Role; counts: boolean }[],
): RosterPerson[] {
  const known = new Map(book.map((person) => [person.account, person]));
  const next = Math.max(0, ...book.map(({ since }) => since)) + 1;
  return after.flatMap(({ account, role, counts }) => {
    const before = known.get(account);
    if (counts && before?.role !== role) {
      return [{ account, role, since: next }];
    }
    return before === undefined ? [] : [before];
  });
}

const isMember = (place: Role | null): boolean => place !== null && place !== 'invited';

/**
 * What the book has after a roster, or null when its people are not those of the room.
 *
 * Only people are compared. A new period names people of the room alone. Beside a change somebody else may
 * stand as well who has a device inside or stood in the last roster, for a member's device may not take them
 * out; that gives them nothing. Nobody is missing who is in the room and has a device inside, or in a new
 * period who can be brought in, as far as one step goes. The invited are not compared. A role is no reason to refuse: only
 * the owner can bring some of them into the keys, and the devices judge them.
 *
 * The book takes a role that the room has too, from whoever may give it by the rule of the devices: the
 * owner gives all of them, an admin brings newcomers in as members, and anybody makes an invited person a
 * member and names who follows an owner that left. Whoever is back in the group without a device inside, and
 * in the room as a member, is one with an admin's change: were they an admin in the keys still, a true
 * roster would say so.
 *
 * Somebody whom a roster lacks keeps their entry while they are in the room, for nobody loses a place by a
 * roster that says nothing of them: the change is taken, and the book stays. Out go those who left the room,
 * and somebody who is suspended if the sender may take them out in the keys. Holds nothing: the queue is held.
 */
export async function bookAfter(
  tx: Tx,
  given: {
    queue: Pick<Queue, 'id' | 'roomId'>;
    /** Who sends it, and as what the room has them. */
    account: Uuid;
    sender: Role | null;
    /** Of a period, before which nobody is inside. */
    isStart: boolean;
    /** Null: it could not be read. */
    people: readonly RosterPerson[] | null;
    added: readonly DeviceRef[];
    removed: readonly DeviceRef[];
    now: Date;
  },
): Promise<RosterPerson[] | null> {
  const { queue, account, sender, isStart, people, added, removed, now } = given;
  const named = new Map((people ?? []).map((person) => [person.account, person]));
  if (people === null || named.size !== people.length || !named.has(account)) {
    return null;
  }
  const known = await readKnown(tx, queue, [...named.keys()], now);
  const before = isStart ? new Map<Uuid, boolean>() : await readInside(tx, queue.id, removed);
  const comers = new Set(added.map((one) => one.account));
  const inside = new Set([...comers, ...[...before].flatMap(([id, stays]) => (stays ? [id] : []))]);
  const isNamed = (id: Uuid): boolean => (named.get(id)?.role ?? 'invited') !== 'invited';
  const isStep = isStart && added.length < PROTECTED_LIMITS.addPerChange;
  for (const [id, { place, role, isActive, isGone, canCome }] of known) {
    const mayStand = isMember(place) || (!isStart && (role !== null || isGone || inside.has(id)));
    const isBrought = isStep && canCome && (isActive || place === 'owner');
    if (isNamed(id) ? !mayStand : isMember(place) && (inside.has(id) || isBrought)) {
      return null;
    }
  }
  // The devices go by the role in the keys, which somebody keeps until a change says that it is another.
  const senders = [sender, known.get(account)?.role];
  const isOwner = senders.includes('owner');
  const isLed = isOwner || senders.includes('admin');
  const isOwnerLeft = [...known.values()].some(
    ({ role, place }) => role === 'owner' && isMember(place),
  );
  const mayGive = (gets: Role, { account: id, place, role }: Known): boolean => {
    const isBack = !isStart && place === 'member' && comers.has(id) && !before.has(id);
    const isNew = role === null || role === 'invited' || isBack;
    // An admin brings in as a member whom the room has made an admin meanwhile.
    if (gets === 'member' && isNew && isMember(place)) return isLed || role === 'invited';
    return (
      gets === place &&
      (isOwner || (gets === 'owner' && !isOwnerLeft) || (gets === 'invited' && isLed))
    );
  };
  const book: RosterPerson[] = [];
  const after: { account: Uuid; role: Role; counts: boolean }[] = [];
  for (const [id, one] of known) {
    const { place, role, since, isActive } = one;
    if (role !== null && since !== null) book.push({ account: id, role, since });
    const said = named.get(id);
    if (said !== undefined) {
      after.push({ account: id, role: said.role, counts: mayGive(said.role, one) });
    } else if (
      role !== null &&
      isMember(place) &&
      (isActive || place === 'owner' || !(isOwner || (isLed && role === 'member')))
    ) {
      after.push({ account: id, role, counts: false });
    }
  }
  return countRoles(book, after);
}

/** Keeps who is in the last roster, as what and since when. */
export async function keepRoster(
  tx: Tx,
  queueId: string,
  people: readonly RosterPerson[],
): Promise<void> {
  const q = sql`${queueId}::uuid`;
  const ids = idArray(people.map(({ account }) => account));
  const lists = sql`(select lists from chat_queues where id = ${q})`;
  // index: chat_people_pkey, chat_queues_pkey
  await tx.execute<never>(
    sql`update chat_people set role = null, since = null, moved = ${lists}
        where queue_id = ${q} and role is not null and account_id <> all(${ids})`,
  );
  const roles = sql.param(people.map(({ role }) => role));
  const numbers = sql.param(people.map(({ since }) => since));
  // Whoever has no account any more is not written down again. index: chat_people_pkey, users_pkey
  await tx.execute<never>(
    sql`insert into chat_people as mine (queue_id, account_id, role, since, moved)
        select ${q}, one.id, one.role, one.since, ${lists}
        from unnest(${ids}, ${roles}::text[], ${numbers}::bigint[]) one (id, role, since)
        join users u on u.id = one.id
        order by one.id
        on conflict (queue_id, account_id) do update
          set role = excluded.role, since = excluded.since, moved = excluded.moved
          where (mine.role, mine.since) is distinct from (excluded.role, excluded.since)`,
  );
}

/**
 * Who has the group once its owner is gone, by the keys: whoever has been an admin longest, else whoever
 * has been a member longest, and of two with one number the smaller account. Nobody is passed over for a
 * suspension. The devices go by the same rule, so the room has to name the same person. Null while no
 * roster is known, or nobody in it is left: then the room alone decides. It holds the queue, so that no
 * change alters the roster before the room has its new owner: call it with the room held.
 */
export async function followerByKeys(
  tx: Tx,
  { roomId, ownerId }: { roomId: string; ownerId: string },
): Promise<Uuid | null> {
  // index: chat_queues_room
  await tx.execute<never>(
    sql`select 1 from chat_queues where room_id = ${roomId}::uuid for no key update`,
  );
  // index: chat_queues_room, chat_people_pkey, room_members_pkey, users_pkey
  const [next] = await tx.execute<{ id: string }>(
    sql`select said.account_id as id from chat_queues q
        join chat_people said on said.queue_id = q.id and said.role in ('owner', 'admin', 'member')
        join room_members m
          on m.room_id = q.room_id and m.user_id = said.account_id and m.status = 'active'
        join users u on u.id = said.account_id and u.status in ('active', 'suspended')
        where q.room_id = ${roomId}::uuid and said.account_id <> ${ownerId}::uuid
        order by case said.role when 'owner' then 0 when 'admin' then 1 else 2 end,
                 said.since, said.account_id
        limit 1`,
    'objects',
  );
  return next?.id ?? null;
}
