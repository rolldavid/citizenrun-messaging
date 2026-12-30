import { sql } from 'drizzle-orm';
import type { DeviceRef, Role, Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { shownAsOpen } from '../store/groups.ts';
import { idArray } from '../store/sql.ts';
import type { RosterPerson } from './host.ts';
import type { Queue } from './queues.ts';

// Who is in a group and as what, as the keys of its devices have it: the roster that came with the last
// change of people or roles. The room says who belongs into the group; this says what the devices know of
// it, and `since` who follows its last owner. A roster is what whoever sent it claims: here a mistake is
// found, and a claim against the room is stopped. The rest only the devices can see.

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
  /** Others can name this person in a roster. */
  hasDevice: boolean;
};

async function readKnown(
  tx: Tx,
  { id, roomId }: Pick<Queue, 'id' | 'roomId'>,
  named: readonly Uuid[],
  now: Date,
): Promise<Map<Uuid, Known>> {
  const [q, room] = [sql`${id}::uuid`, sql`${roomId}::uuid`];
  // index: chat_people_pkey, room_members_room, room_members_pkey, room_invitations_room, users_pkey,
  // chat_identities_current, chat_devices_account
  const rows = await tx.execute<Known>(
    sql`select one.id as account, last.role, last.since::float8 as since,
               case when m.role is not null then m.role
                    when exists (select 1 from room_invitations i
                                 where i.room_id = ${room} and i.invitee_id = one.id
                                   and ${shownAsOpen(now)}) then 'invited' end as place,
               coalesce(u.status = 'active', false) as "isActive", u.id is null as "isGone",
               exists (select 1 from chat_identities i
                       join chat_devices d on d.account_id = i.account_id and d.status = 'active'
                       where i.account_id = one.id and i.state = 'current') as "hasDevice"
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

/** The highest number the last roster had; 0 while none is known. */
async function readTop(tx: Tx, queueId: string): Promise<number> {
  // index: chat_queues_pkey
  const [row] = await tx.execute<{ top: number }>(
    sql`select roster_top::float8 as top from chat_queues where id = ${queueId}::uuid`,
    'objects',
  );
  return row?.top ?? 0;
}

/** The accounts with a device inside a held group once these have come and gone. */
async function insideAfter(
  tx: Tx,
  queueId: string,
  added: readonly DeviceRef[],
  removed: readonly DeviceRef[],
): Promise<Uuid[]> {
  // index: chat_cursors_pkey, chat_devices_pkey
  const stay = await tx.execute<{ id: string }>(
    sql`select distinct d.account_id as id
        from chat_cursors k join chat_devices d on d.id = k.device_id
        where k.queue_id = ${queueId}::uuid and k.status = 'active'
          and k.device_id <> all(${idArray(removed.map(({ device }) => device))})`,
    'objects',
  );
  return [...stay.map(({ id }) => id), ...added.map(({ account }) => account)];
}

/** The numbers of a new roster beside those of the last one, whose highest was `top`. */
export function hasGoodNumbers(given: {
  kept: readonly number[];
  fresh: readonly number[];
  top: number;
}): boolean {
  const { kept, fresh, top } = given;
  const highest = Math.max(0, ...kept);
  const [first, ...others] = new Set(fresh);
  // The core gives the highest there was and one more. It is lower than that by the book when somebody
  // said more of a change than it did; whoever has it is the last in line all the same.
  return (
    highest <= top &&
    others.length === 0 &&
    (first === undefined || (first >= highest && first <= top + 1))
  );
}

/**
 * Whether a roster follows from the last one and from the room. Holds nothing: the queue is held.
 * - Whoever it keeps as they were may stay. Somebody new, or in another role, has the role of the room, and
 *   only those who lead the group bring that. Any member may name the owner, when the room has another, and
 *   whoever gave the group away the role that is left to them.
 * - It leaves out nobody who belongs into the group, and nobody with a device that stays inside. Somebody
 *   suspended may be taken out, but for the owner.
 * - All that is new has one number, which is not below any that stays.
 * - A new period has the roles of the room, and everybody in it whom others can name or who was in the last
 *   roster, with a device or without.
 */
export async function takesRoster(
  tx: Tx,
  given: {
    queue: Pick<Queue, 'id' | 'roomId'>;
    /** Who sends it. */
    account: Uuid;
    isLed: boolean;
    /** Of a period, before which nobody is inside. */
    isStart: boolean;
    /** Null: it could not be read. */
    people: readonly RosterPerson[] | null;
    added: readonly DeviceRef[];
    removed: readonly DeviceRef[];
    now: Date;
  },
): Promise<boolean> {
  const { queue, account, isLed, isStart, people, added, removed, now } = given;
  const named = new Map((people ?? []).map((person) => [person.account, person]));
  if (people === null || named.size !== people.length || !named.has(account)) {
    return false;
  }
  const known = await readKnown(tx, queue, [...named.keys()], now);
  const [kept, fresh]: [number[], number[]] = [[], []];
  for (const { account: id, role, since } of people) {
    const before = known.get(id);
    const isOfRoom = role === before?.place;
    if (isStart && !isOfRoom) {
      return false;
    }
    if (before?.isGone === true || (role === before?.role && since === before.since)) {
      kept.push(since);
    } else if (isOfRoom && role !== before.role && (isLed || role === 'owner' || id === account)) {
      fresh.push(since);
    } else {
      return false;
    }
  }
  const top = await readTop(tx, queue.id);
  if (top > 0 && !hasGoodNumbers({ kept, fresh, top })) {
    return false;
  }
  for (const [id, { place, role, isActive, hasDevice }] of known) {
    const belongs = place === 'owner' || (isActive && (place === 'admin' || place === 'member'));
    if (belongs && !named.has(id) && (role !== null || (isStart && hasDevice))) {
      return false;
    }
  }
  const inside = isStart
    ? added.map((one) => one.account)
    : await insideAfter(tx, queue.id, added, removed);
  return inside.every((id) => (named.get(id)?.role ?? 'invited') !== 'invited');
}

/** Keeps what a roster says of each person. An empty one: nothing is known of anybody. */
export async function keepRoster(
  tx: Tx,
  queueId: string,
  people: readonly RosterPerson[],
): Promise<void> {
  const q = sql`${queueId}::uuid`;
  const ids = idArray(people.map(({ account }) => account));
  // index: chat_people_pkey
  await tx.execute<never>(
    sql`update chat_people set role = null, since = null
        where queue_id = ${q} and role is not null and account_id <> all(${ids})`,
  );
  const roles = sql.param(people.map(({ role }) => role));
  const numbers = sql.param(people.map(({ since }) => since));
  // Whoever has no account any more is not written down again. index: chat_people_pkey, users_pkey
  await tx.execute<never>(
    sql`insert into chat_people as mine (queue_id, account_id, role, since)
        select ${q}, one.id, one.role, one.since
        from unnest(${ids}, ${roles}::text[], ${numbers}::bigint[]) one (id, role, since)
        join users u on u.id = one.id
        order by one.id
        on conflict (queue_id, account_id) do update
          set role = excluded.role, since = excluded.since
          where (mine.role, mine.since) is distinct from (excluded.role, excluded.since)`,
  );
  const top = Math.max(0, ...people.map(({ since }) => since));
  // index: chat_queues_pkey
  await tx.execute<never>(sql`update chat_queues set roster_top = ${top} where id = ${q}`);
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
