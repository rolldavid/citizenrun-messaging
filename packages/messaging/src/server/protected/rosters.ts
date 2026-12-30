import { sql } from 'drizzle-orm';
import type { DeviceRef, Role, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { shownAsOpen } from '../store/groups.ts';
import { timestamptz as at } from '../store/params.ts';
import { idArray } from '../store/sql.ts';
import type { RosterPerson } from './host.ts';
import type { Queue } from './queues.ts';

// Who is in a group and as what, as the keys of its devices have it: the roster that came with the last
// change of people or roles. The room says who belongs into the group; this says what the devices know of
// it, and `since` who follows its last owner. A roster is what whoever sent it claims: here a mistake is
// found, and a claim against the room is stopped. The rest only the devices can see.

/** Somebody in one of the rosters that are kept, in the room, or named by a new roster. */
type Known = {
  account: Uuid;
  /** In the last roster; null for somebody who was not in it. */
  role: Role | null;
  since: number | null;
  /** The same before a change that left out somebody the room still names. */
  firstRole: Role | null;
  firstSince: number | null;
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
               last.first_role as "firstRole", last.first_since::float8 as "firstSince",
               case when m.role is not null then m.role
                    when exists (select 1 from room_invitations i
                                 where i.room_id = ${room} and i.invitee_id = one.id
                                   and ${shownAsOpen(now)}) then 'invited' end as place,
               coalesce(u.status = 'active', false) as "isActive", u.id is null as "isGone",
               exists (select 1 from chat_identities i
                       join chat_devices d on d.account_id = i.account_id and d.status = 'active'
                       where i.account_id = one.id and i.state = 'current') as "hasDevice"
        from (select account_id as id from chat_people
              where queue_id = ${q} and (role is not null or first_role is not null)
              union select user_id from room_members where room_id = ${room} and status = 'active'
              union select id from unnest(${idArray(named)}) given (id)) one
        left join chat_people last on last.queue_id = ${q} and last.account_id = one.id
        left join room_members m
          on m.room_id = ${room} and m.user_id = one.id and m.status = 'active'
        left join users u on u.id = one.id`,
    'objects',
  );
  return new Map(rows.map((row) => [row.account, row]));
}

/**
 * The highest numbers of the last roster, and of the one before somebody was left out whom the room still
 * names; 0 while none is known. `isSplit`: there are two.
 */
async function readTops(
  tx: Tx,
  queueId: string,
): Promise<{ last: number; first: number; isSplit: boolean }> {
  // index: chat_queues_pkey
  const [row] = await tx.execute<{ last: number; first: number; isSplit: boolean }>(
    sql`select roster_top::float8 as last, first_top::float8 as first,
               split_at is not null as "isSplit"
        from chat_queues where id = ${queueId}::uuid`,
    'objects',
  );
  return row ?? { last: 0, first: 0, isSplit: false };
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
 * What a roster is beside the ones that are kept. `leaves_out`: it takes out somebody the room still names.
 * Their devices say so when that person left, and the server cannot read it.
 */
export type RosterFit = 'no' | 'follows' | 'leaves_out';

type Given = {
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
};

/** One of the two rosters a group may have: the role and the number of a person in it. */
type Book = {
  of: (one: Known | undefined) => { role: Role | null; since: number | null };
  top: number;
  /** Of two: the last one, which lacks people whom the one before it has. */
  isDoubted: boolean;
};

const isIn = (role: Role | null): boolean => role !== null && role !== 'invited';

const belongs = ({ place, isActive }: Known): boolean =>
  place === 'owner' || (isActive && (place === 'admin' || place === 'member'));

/** Who has the group, by one roster, among those a new one names. The rule of `followerByKeys`. */
function heirAmong(named: ReadonlySet<Uuid>, known: Map<Uuid, Known>, book: Book): Uuid | null {
  const [first] = [...known.values()]
    .flatMap((one) => {
      const { role, since } = book.of(one);
      return named.has(one.account) && (role === 'admin' || role === 'member')
        ? [{ id: one.account, rank: role === 'admin' ? 0 : 1, since: since ?? 0 }]
        : [];
    })
    .toSorted((a, b) => a.rank - b.rank || a.since - b.since || (a.id < b.id ? -1 : 1));
  return first?.id ?? null;
}

function fitTo(book: Book, known: Map<Uuid, Known>, given: Given): RosterFit {
  const { account, isLed, isStart } = given;
  const people = given.people ?? [];
  const named = new Set(people.map((one) => one.account));
  const missing = [...known.values()].filter((one) => belongs(one) && !named.has(one.account));
  const isLeftOut = (one: Known): boolean => book.of(one).role !== null;
  if (
    isStart &&
    missing.some(
      (one) => isLeftOut(one) || (one.hasDevice && !(book.isDoubted && one.firstRole !== null)),
    )
  ) {
    return 'no';
  }
  const leavers = isStart ? [] : missing.filter(isLeftOut);
  const isOwnerOut = leavers.some((one) => book.of(one).role === 'owner');
  const heir = isOwnerOut ? heirAmong(named, known, book) : null;
  if (isOwnerOut && !people.some((one) => one.account === heir && one.role === 'owner')) {
    return 'no';
  }
  const [kept, fresh]: [number[], number[]] = [[], []];
  for (const { account: id, role, since } of people) {
    const one = known.get(id);
    const before = book.of(one);
    const isAsBefore = role === before.role && since === before.since;
    const isOfRoom = role === one?.place;
    if (isStart && !isOfRoom && !(book.isDoubted && role === before.role)) {
      return 'no';
    }
    if (one?.isGone === true || isAsBefore) {
      kept.push(since);
    } else if (
      role !== before.role &&
      ((isOfRoom && (isLed || role === 'owner' || id === account)) || id === heir)
    ) {
      fresh.push(since);
    } else {
      return 'no';
    }
  }
  if (book.top > 0 && !hasGoodNumbers({ kept, fresh, top: book.top })) {
    return 'no';
  }
  return leavers.length > 0 ? 'leaves_out' : 'follows';
}

/**
 * Whether a roster follows from the last one and from the room. Holds nothing: the queue is held.
 * - Whoever it keeps as they were may stay. Somebody new, or in another role, has the role of the room, and
 *   only those who lead the group bring that. Any member may name the owner, when the room has another, and
 *   whoever gave the group away the role that is left to them. There is one owner at most.
 * - A change may leave out somebody who belongs into the group, together with all their devices, for they
 *   may have said that they leave. When it is the owner it names the one who follows, and nobody else.
 * - Nobody with a device that stays inside is left out. Somebody suspended may be taken out.
 * - All that is new has one number, which is not below any that stays.
 * - A new period has the roles of the room, and everybody in it whom others can name or who was in the last
 *   roster, with a device or without. After somebody was left out it may follow from the roster of before,
 *   or from the last one with the roles there: only the devices know which is true.
 */
export async function takesRoster(tx: Tx, given: Given): Promise<RosterFit> {
  const { queue, account, isStart, people, added, removed, now } = given;
  const named = new Map((people ?? []).map((person) => [person.account, person]));
  if (
    people === null ||
    named.size !== people.length ||
    !named.has(account) ||
    people.filter(({ role }) => role === 'owner').length > 1
  ) {
    return 'no';
  }
  const inside = isStart
    ? added.map((one) => one.account)
    : await insideAfter(tx, queue.id, added, removed);
  if (!inside.every((id) => isIn(named.get(id)?.role ?? null))) {
    return 'no';
  }
  const known = await readKnown(tx, queue, [...named.keys()], now);
  const tops = await readTops(tx, queue.id);
  const last: Book = {
    of: (one) => ({ role: one?.role ?? null, since: one?.since ?? null }),
    top: tops.last,
    isDoubted: tops.isSplit,
  };
  const fit = fitTo(last, known, given);
  if (fit !== 'no' || !isStart || !tops.isSplit) {
    return fit;
  }
  const first: Book = {
    of: (one) => ({ role: one?.firstRole ?? null, since: one?.firstSince ?? null }),
    top: tops.first,
    isDoubted: false,
  };
  return fitTo(first, known, given);
}

/**
 * Whether this person leads the group by a roster while there are two: whoever does by either one may begin
 * the next period.
 */
export async function leadsByKeys(tx: Tx, queueId: string, account: string): Promise<boolean> {
  // index: chat_queues_pkey, chat_people_pkey
  const [row] = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_queues q join chat_people said on said.queue_id = q.id
        where q.id = ${queueId}::uuid and q.split_at is not null
          and said.account_id = ${account}::uuid
          and (said.role in ('owner', 'admin') or said.first_role in ('owner', 'admin'))`,
    'objects',
  );
  return row !== undefined;
}

/**
 * How many groups have had somebody in the room, and not in the keys, since before `before`: a change said
 * that they left, and they are still there.
 */
export async function countApart(db: Db | Tx, before: Date): Promise<number> {
  // index: chat_queues_split, chat_people_pkey, room_members_pkey, users_pkey
  const [row] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from chat_queues q
        where q.split_at < ${at(before)}
          and exists (select 1 from chat_people said
                      join room_members m on m.room_id = q.room_id and m.user_id = said.account_id
                        and m.status = 'active'
                      join users u on u.id = m.user_id and u.status = 'active'
                      where said.queue_id = q.id and said.role is null
                        and said.first_role is not null)`,
    'objects',
  );
  return row?.n ?? 0;
}

/** Keeps the roster there is beside the next ones, until a new period. The first of several counts. */
export async function splitRoster(tx: Tx, queueId: string, now: Date): Promise<void> {
  // index: chat_queues_pkey, chat_people_pkey
  const split = await tx.execute<never>(
    sql`update chat_queues set split_at = ${at(now)}, first_top = roster_top
        where id = ${queueId}::uuid and split_at is null`,
  );
  if (split.rowCount === 1) {
    await tx.execute<never>(
      sql`update chat_people set first_role = role, first_since = since
          where queue_id = ${queueId}::uuid and role is not null`,
    );
  }
}

/** With a new period there is one roster again. */
export async function joinRosters(tx: Tx, queueId: string): Promise<void> {
  // index: chat_queues_pkey, chat_people_pkey
  const joined = await tx.execute<never>(
    sql`update chat_queues set split_at = null, first_top = 0
        where id = ${queueId}::uuid and split_at is not null`,
  );
  if (joined.rowCount === 1) {
    await tx.execute<never>(
      sql`update chat_people set first_role = null, first_since = null
          where queue_id = ${queueId}::uuid and first_role is not null`,
    );
  }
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
 * roster is known, or nobody in it is left: then the room alone decides. While there are two rosters it goes
 * by the one of before: a false change is not to say who has the group. It holds the queue, so that no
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
        join lateral (
          select p.account_id, case when q.split_at is null then p.role else p.first_role end as role,
                 case when q.split_at is null then p.since else p.first_since end as since
          from chat_people p where p.queue_id = q.id) said on said.role in ('owner', 'admin', 'member')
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
