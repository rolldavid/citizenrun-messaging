import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { ChatKind, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { shownAsOpen } from '../store/groups.ts';
import { idArray } from '../store/sql.ts';
import type { ProtectedHost } from './host.ts';

// One queue for each chat: a period, an epoch and the places of what was sent. Who is in it is not
// written here again; it follows from the conversation, the group or the account behind it. Locks are
// taken in this order: identity, devices by id, challenge, conversation or room, queues by id, cursors.

/**
 * Whether a change has to go before the next text, and who would have to make it: anybody in the group,
 * or only those who lead it, because it adds or takes out a person. Who cannot make it writes on.
 */
export type ChangeDue = 'no' | 'led' | 'all';

export type Queue = {
  id: Uuid;
  kind: ChatKind;
  conversationId: Uuid | null;
  roomId: Uuid | null;
  accountId: Uuid | null;
  period: number;
  /** The lowest number the next period may have. */
  nextPeriod: number;
  epoch: number;
  head: number;
  ended: number;
  /** See the table: a hint that saves a useless text, and no protection. */
  lists: number;
  changeDue: ChangeDue;
};

type QueueRow = Omit<Queue, 'epoch' | 'head' | 'ended' | 'lists'> & {
  epoch: string;
  head: string;
  ended: string;
  lists: string;
};

/** SQL: above every number a device may know from before a restore. */
const nextPeriodOf = (q: SQL): SQL => sql`greatest(${q}.period + 1, ${q}.next_period)`;

const COLUMNS = sql`q.id, q.kind, q.conversation_id as "conversationId", q.room_id as "roomId",
  q.account_id as "accountId", q.period,
  ${nextPeriodOf(sql`q`)} as "nextPeriod", q.epoch, q.head_place as head, q.ended_place as ended,
  q.lists, q.change_due as "changeDue"`;

const queueOf = (row: QueueRow): Queue => ({
  ...row,
  epoch: Number(row.epoch),
  head: Number(row.head),
  ended: Number(row.ended),
  lists: Number(row.lists),
});

export async function readQueue(db: Db | Tx, queueId: string): Promise<Queue | null> {
  // index: chat_queues_pkey
  const [row] = await db.execute<QueueRow>(
    sql`select ${COLUMNS} from chat_queues q where q.id = ${queueId}::uuid`,
    'objects',
  );
  return row === undefined ? null : queueOf(row);
}

/** Holds the queue: everything that takes a place, or changes who is in the chat, does so first. */
export async function holdQueue(tx: Tx, queueId: string): Promise<Queue | null> {
  // index: chat_queues_pkey
  const [row] = await tx.execute<QueueRow>(
    sql`select ${COLUMNS} from chat_queues q where q.id = ${queueId}::uuid for no key update`,
    'objects',
  );
  return row === undefined ? null : queueOf(row);
}

/**
 * SQL: the accounts in the chat of the row `q`. In a group those alone whose account is in use: somebody
 * who is suspended, or closes the account, is out of it until that is over. Two people stay two.
 */
export function peopleOf(q: SQL): SQL {
  // index: conversations_pkey, room_members_room, users_pkey
  return sql`(select p.account_id from (
      select ${q}.account_id as account_id where ${q}.kind = 'own'
      union all
      select side.id from conversations c cross join lateral (values (c.user_a), (c.user_b)) side (id)
      where c.id = ${q}.conversation_id and ${q}.kind = 'dm'
      union all
      select m.user_id from room_members m
      where m.room_id = ${q}.room_id and m.status = 'active' and ${q}.kind = 'group'
    ) p join users u on u.id = p.account_id and (u.status = 'active' or ${q}.kind <> 'group'))`;
}

/** SQL: the devices that belong into the group of the row `q`, as `(device_id, account_id)`. */
function wantedIn(q: SQL): SQL {
  // index: chat_devices_account
  return sql`(select d.id as device_id, d.account_id from ${peopleOf(q)} p
    join chat_devices d on d.account_id = p.account_id and d.status = 'active')`;
}

/** SQL: whether somebody could bring this device into a group now. */
function hasPackage(deviceId: SQL): SQL {
  // index: chat_key_packages_next
  return sql`exists (select 1 from chat_key_packages pack
                     where pack.device_id = ${deviceId} and pack.expires_at > now())`;
}

/**
 * SQL: compares the devices in the group of `q` with those that belong into it. Anybody can take out the
 * devices that came off the list of a person in the group. A person who goes, is suspended or has no
 * account any more is for those who lead the group; nothing is given to such a device meanwhile.
 *
 * A device that only has to come in holds up a chat of two, unless nobody could bring it in. In a group it
 * holds up nobody: one member whose packages are of no use could make the whole group mute, and a full one
 * has no place for it.
 */
function changeDueIn(q: SQL): SQL {
  // index: chat_cursors_pkey, chat_devices_pkey, chat_cursors_device
  return sql`(
    select case when bool_or(is_known) then 'all' when count(*) > 0 then 'led' else 'no' end from (
      select ${q}.kind <> 'group'
             or exists (select 1 from ${peopleOf(q)} p where p.account_id = d.account_id) as is_known
      from chat_cursors k left join chat_devices d on d.id = k.device_id
      where k.queue_id = ${q}.id and k.status = 'active'
        and not exists (select 1 from ${wantedIn(q)} w where w.device_id = k.device_id)
      union all
      select true
      from ${wantedIn(q)} w
      where ${q}.kind <> 'group' and ${hasPackage(sql`w.device_id`)}
        and not exists (select 1 from chat_cursors k
                        where k.queue_id = ${q}.id and k.device_id = w.device_id
                          and k.status = 'active')) wrong)`;
}

/** Works out again, for a held queue, whether a change is due. */
export async function settleChangeDue(tx: Tx, queueId: string): Promise<ChangeDue> {
  // index: chat_queues_pkey
  const [row] = await tx.execute<{ due: ChangeDue }>(
    sql`update chat_queues q set change_due = ${changeDueIn(sql`q`)}
        where q.id = ${queueId}::uuid returning change_due as due`,
    'objects',
  );
  return row?.due ?? 'no';
}

export type DevicePlace = {
  accountId: string | null;
  /** It belongs into the group. */
  isWanted: boolean;
  isInside: boolean;
  /** It is inside, cannot follow any more, and asks to be taken in again. */
  asksAgain: boolean;
};

/** Where each of these devices stands. */
export async function readPlaces(
  tx: Tx,
  queueId: string,
  deviceIds: readonly string[],
): Promise<Map<string, DevicePlace>> {
  // index: chat_queues_pkey, chat_cursors_pkey
  const rows = await tx.execute<DevicePlace & { id: string }>(
    sql`select named.id, w.account_id as "accountId", w.device_id is not null as "isWanted",
               k.device_id is not null as "isInside",
               k.rejoin_package is not null as "asksAgain"
        from chat_queues q
        cross join unnest(${idArray(deviceIds)}) named (id)
        left join lateral ${wantedIn(sql`q`)} w on w.device_id = named.id
        left join chat_cursors k
          on k.queue_id = q.id and k.device_id = named.id and k.status = 'active'
        where q.id = ${queueId}::uuid`,
    'objects',
  );
  return new Map(rows.map(({ id, ...place }) => [id, place]));
}

/** Whether an account is in the chat now. */
export async function isInChat(db: Db | Tx, queueId: string, accountId: string): Promise<boolean> {
  const [row] = await db.execute<{ one: number }>(
    sql`select 1 as one from chat_queues q
        where q.id = ${queueId}::uuid
          and exists (select 1 from ${peopleOf(sql`q`)} p
                      where p.account_id = ${accountId}::uuid)`,
    'objects',
  );
  return row !== undefined;
}

/** SQL: the queues of one account's chats, those it has left but still has a device in among them. */
function queuesOf(accountId: string): SQL {
  const a = sql`${accountId}::uuid`;
  // index: chat_queues_account, conversations_user_a, conversations_user_b, chat_queues_conversation,
  // room_members_user, chat_queues_room, chat_devices_account_all, chat_cursors_device
  return sql`(select q.id from chat_queues q where q.account_id = ${a}
    union select q.id from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_a = ${a}
    union select q.id from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_b = ${a}
    union select q.id from room_members m join chat_queues q on q.room_id = m.room_id
          where m.user_id = ${a} and m.status = 'active'
    union select k.queue_id from chat_devices d join chat_cursors k on k.device_id = d.id
          where d.account_id = ${a})`;
}

/** Holds every chat of an account, before anything of its devices in them is touched. */
export async function holdQueuesOf(tx: Tx, accountId: string): Promise<void> {
  await tx.execute<never>(
    sql`select 1 from chat_queues where id in ${queuesOf(accountId)} order by id for no key update`,
  );
}

async function move(tx: Tx, which: SQL): Promise<string[]> {
  const held = await tx.execute<{ id: string }>(
    sql`select id from chat_queues where id in ${which} order by id for no key update`,
    'objects',
  );
  if (held.length === 0) {
    return [];
  }
  const ids = held.map(({ id }) => id);
  // Looked at after all are held: whoever changed one of them before is seen.
  await tx.execute<never>(
    sql`update chat_queues q set lists = lists + 1, change_due = ${changeDueIn(sql`q`)}
        where q.id = any(${idArray(ids)})`,
  );
  return ids;
}

/**
 * Notes for held groups where they stood when the account was suspended, and when that is over which
 * places its devices are never given. The changes among them they still get, to follow the keys.
 */
async function settlePause(tx: Tx, accountId: string, queueIds: readonly string[]): Promise<void> {
  // index: users_pkey, chat_devices_account_all, chat_cursors_pkey, chat_queues_pkey
  await tx.execute<never>(
    sql`update chat_cursors k
        set paused_place = case when u.status = 'active' then null
                                else coalesce(k.paused_place, q.head_place) end,
            skipped = case when u.status = 'active'
                           then k.skipped + int8multirange(int8range(k.paused_place, q.head_place, '(]'))
                           else k.skipped end
        from chat_devices d, users u, chat_queues q
        where d.account_id = ${accountId}::uuid and u.id = d.account_id and k.device_id = d.id
          and q.id = k.queue_id and q.id = any(${idArray(queueIds)}) and q.kind = 'group'
          and (u.status = 'active') = (k.paused_place is not null)`,
  );
}

/**
 * The devices of an account, or the account itself, changed: every chat it is in learns that the lists
 * are not what they were. The application calls it in the transaction in which somebody is suspended,
 * let back in, or closes the account; a change of the device list does it by itself.
 */
export async function noteAccountMoved(tx: Tx, accountId: string): Promise<void> {
  await settlePause(tx, accountId, await move(tx, queuesOf(accountId)));
}

/** Somebody came into a group, left it or has another role. In the transaction that did it. */
export async function noteRoomMoved(tx: Tx, roomId: string): Promise<void> {
  // index: chat_queues_room
  const held = await move(
    tx,
    sql`(select q.id from chat_queues q where q.room_id = ${roomId}::uuid)`,
  );
  // Whoever was out of the keys before leaving the room has nothing more to fetch.
  // index: chat_cursors_out, chat_devices_pkey, room_members_pkey
  await tx.execute<never>(
    sql`delete from chat_cursors k using chat_devices d
        where k.queue_id = any(${idArray(held)}) and k.status = 'out' and d.id = k.device_id
          and not exists (select 1 from room_members m
                          where m.room_id = ${roomId}::uuid and m.user_id = d.account_id
                            and m.status = 'active')`,
  );
}

/** So many requests that wait for a person are named to them at a time. */
export const REQUESTS_NAMED = 20;

/**
 * The requests a person finds: those of the oldest accounts. The others wait, and move up when one is
 * answered or ends. Nobody who asks is told, and `isMore` names no number.
 */
export async function namedRequests(
  db: Db | Tx,
  input: { accountId: string; sees: ProtectedHost['store']['visibleTo'] },
): Promise<{ ids: Uuid[]; isMore: boolean }> {
  const a = sql`${input.accountId}::uuid`;
  // index: conversations_user_a, conversations_user_b, chat_queues_conversation, users_pkey
  const rows = await db.execute<{ id: string }>(
    sql`select q.id from conversations c
        join chat_queues q on q.conversation_id = c.id
        join users u on u.id = c.requested_by
        where (c.user_a = ${a} or c.user_b = ${a}) and c.status = 'request'
          and c.requested_by <> ${a} and ${input.sees(input.accountId, sql`c.requested_by`)}
        order by u.created_at, u.id limit ${REQUESTS_NAMED + 1}`,
    'objects',
  );
  const ids = rows.slice(0, REQUESTS_NAMED).map(({ id }) => id);
  return { ids, isMore: rows.length > REQUESTS_NAMED };
}

/**
 * Tells the servers that a chat has something new. Whoever declined it hears nothing of it any more. Who
 * has not answered yet hears of a text alone, and only when the request is among those they find.
 */
export async function emitQueue(
  tx: Tx,
  host: Pick<ProtectedHost, 'emit' | 'store'>,
  queue: Pick<Queue, 'id' | 'kind'>,
  news: { place: number; isText: boolean },
): Promise<void> {
  const { place: h, isText } = news;
  if (queue.kind === 'group') {
    await host.emit(tx, { t: 'chat_queue', q: queue.id, h, u: null });
    return;
  }
  const people = await tx.execute<{ id: string; isAsked: boolean }>(
    sql`select p.account_id as id,
               coalesce(c.status = 'request' and c.requested_by <> p.account_id, false) as "isAsked"
        from chat_queues q cross join lateral ${peopleOf(sql`q`)} p
        left join conversations c on c.id = q.conversation_id
        where q.id = ${queue.id}::uuid
          and (c.status = 'declined' and c.requested_by <> p.account_id) is not true
        order by 1`,
    'objects',
  );
  const told: string[] = [];
  for (const { id, isAsked } of people) {
    if (!isAsked || (isText && (await isNamed(tx, host, queue.id, id)))) {
      told.push(id);
    }
  }
  await host.emit(tx, { t: 'chat_queue', q: queue.id, h, u: told });
}

/** Whether a request that waits for this person is among those they find. */
export async function isNamed(
  tx: Tx,
  host: Pick<ProtectedHost, 'store'>,
  queueId: string,
  accountId: string,
): Promise<boolean> {
  const { visibleTo: sees } = host.store;
  return (await namedRequests(tx, { accountId, sees })).ids.includes(queueId);
}

export type PersonInChat = {
  account: Uuid;
  /** Of a group. `invited` is said to those alone who lead it. */
  role: 'owner' | 'admin' | 'member' | 'invited';
  /**
   * Which change gave it, by the last roster of the group; null when that has another role, or nobody, and
   * while two rosters are kept that differ about this person.
   */
  since: number | null;
  /** Whose list it is; null while there is none. */
  identity: string | null;
  /** The newest entry of this person's list; null while there is none. */
  listNumber: number | null;
  /** In the group by this book. */
  devices: Uuid[];
  /** On the list, and without a package, so that nobody can bring them in. */
  absent: Uuid[];
  /** The account is being closed for good. It gives and gets nothing in a group, and is taken out of it. */
  isClosed: boolean;
  /** The same until that is over. Whoever owns the group stays its owner. */
  isSuspended: boolean;
};

/** SQL: whom a group has invited, for a viewer who leads it. */
function invitedTo(queueId: string, asked: { viewer: string; now: Date } | null): SQL {
  if (asked === null) {
    return sql`select null::uuid, null::uuid, null::text, null::text where false`;
  }
  // index: chat_queues_pkey, room_members_pkey, room_invitations_room, users_pkey
  return sql`select distinct q.id, u.id, 'invited', u.status
    from chat_queues q
    join room_members lead on lead.room_id = q.room_id and lead.user_id = ${asked.viewer}::uuid
      and lead.status = 'active' and lead.role in ('owner', 'admin')
    join room_invitations i on i.room_id = q.room_id and ${shownAsOpen(asked.now)}
    join users u on u.id = i.invitee_id
    where q.id = ${queueId}::uuid
      and not exists (select 1 from room_members m
                      where m.room_id = q.room_id and m.user_id = u.id and m.status = 'active')`;
}

/**
 * Who is in a chat and with which devices, as the server knows it; the lists themselves say what
 * counts. Null when nothing moved since `known`. Somebody in the group who is not named here has left,
 * or the account is no more. To a `viewer` who leads a group it names the invited too, as long as they look
 * open to those who lead it, also one who declined; an invitation does not raise `lists`.
 */
export async function readPeople(
  db: Db | Tx,
  queueId: string,
  known: number | null,
  asked: { viewer: string; now: Date } | null = null,
): Promise<{ lists: number; people: PersonInChat[] } | null> {
  const queue = await readQueue(db, queueId);
  if (queue === null || queue.lists === known) {
    return null;
  }
  // index: chat_queues_pkey, room_members_room, users_pkey, chat_identities_current,
  // chat_devices_account, chat_cursors_pkey, chat_key_packages_next, chat_people_pkey
  const people = await db.execute<PersonInChat>(
    sql`select p.id as account, p.role,
               (select said.since::float8 from chat_people said
                join chat_queues own on own.id = said.queue_id
                where said.queue_id = p.queue_id and said.account_id = p.id
                  and said.role = p.role
                  and (own.split_at is null or (said.role, said.since)
                         is not distinct from (said.first_role, said.first_since))) as since,
               encode(i.identity, 'hex') as identity,
               i.list_number as "listNumber", p.status not in ('active', 'suspended') as "isClosed",
               p.status = 'suspended' as "isSuspended",
               array(select k.device_id::text from chat_devices d
                     join chat_cursors k on k.device_id = d.id and k.queue_id = p.queue_id
                     where d.account_id = p.id and k.status = 'active'
                     order by k.device_id) as devices,
               array(select d.id::text from chat_devices d
                     where d.account_id = p.id and d.status = 'active' and p.role <> 'invited'
                       and not ${hasPackage(sql`d.id`)}
                     order by d.id) as absent
        from (
          select q.id as queue_id, m.user_id as id, m.role, u.status
          from chat_queues q join room_members m on m.room_id = q.room_id and m.status = 'active'
          join users u on u.id = m.user_id
          where q.id = ${queueId}::uuid
          union all
          select q.id, two.account_id, case q.kind when 'own' then 'owner' else 'member' end, 'active'
          from chat_queues q cross join lateral ${peopleOf(sql`q`)} two
          where q.id = ${queueId}::uuid and q.kind <> 'group'
          union all
          ${invitedTo(queueId, asked)}) p
        left join chat_identities i on i.account_id = p.id and i.state = 'current'
        order by p.id`,
    'objects',
  );
  return { lists: queue.lists, people };
}
