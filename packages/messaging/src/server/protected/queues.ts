import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { ChatKind, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { shownAsOpen } from '../store/groups.ts';
import { timestamptz as at } from '../store/params.ts';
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

/** SQL: the chat of the row `q` is no group that the platform has hidden. Of one nothing is handed out. */
export function isShown(q: SQL): SQL {
  // index: rooms_pkey
  return sql`not exists (select 1 from rooms r where r.id = ${q}.room_id and r.state = 'hidden')`;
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
 * Notes for held groups of whom something moved with the number of `lists` they have now: of these
 * accounts, or of all. Nobody who is going gets an entry by it.
 */
export async function notePeopleMoved(
  tx: Tx,
  queueIds: readonly string[],
  who: readonly string[] | null,
): Promise<void> {
  if (queueIds.length === 0) {
    return;
  }
  const groups = sql`q.id = any(${idArray(queueIds)}) and q.kind = 'group'`;
  // index: chat_people_pkey, chat_queues_pkey
  await tx.execute<never>(
    sql`update chat_people p set moved = q.lists from chat_queues q
        where ${groups} and p.queue_id = q.id and p.moved is distinct from q.lists
          and (${who === null} or p.account_id = any(${idArray(who ?? [])}))`,
  );
  if (who !== null) {
    // index: chat_people_pkey, chat_queues_pkey, users_pkey
    await tx.execute<never>(
      sql`insert into chat_people (queue_id, account_id, moved)
          select q.id, u.id, q.lists from chat_queues q join users u on u.id = any(${idArray(who)})
          where ${groups} and u.status in ('active', 'suspended')
          order by q.id, u.id
          on conflict do nothing`,
    );
  }
}

/**
 * Notes for held groups where they stood when somebody was suspended or left the room, and when that is
 * over which places their devices are never given. The changes among them they still get, to follow the
 * keys. `accountId` null: of everybody with a device there.
 */
async function settlePause(
  tx: Tx,
  queueIds: readonly string[],
  accountId: string | null,
): Promise<void> {
  // index: chat_cursors_pkey, chat_devices_pkey, users_pkey, room_members_pkey, chat_queues_pkey
  await tx.execute<never>(
    sql`update chat_cursors k
        set paused_place = case when now.is_there then null
                                else coalesce(k.paused_place, now.head_place) end,
            skipped = case when now.is_there
                           then k.skipped + int8multirange(int8range(k.paused_place, now.head_place, '(]'))
                           else k.skipped end
        from (select o.queue_id, o.device_id, q.head_place,
                     u.status = 'active' and m.user_id is not null as is_there
              from chat_queues q join chat_cursors o on o.queue_id = q.id
              join chat_devices d on d.id = o.device_id join users u on u.id = d.account_id
              left join room_members m
                on m.room_id = q.room_id and m.user_id = u.id and m.status = 'active'
              where q.id = any(${idArray(queueIds)}) and q.kind = 'group'
                and (${accountId}::uuid is null or u.id = ${accountId}::uuid)) now
        where k.queue_id = now.queue_id and k.device_id = now.device_id
          and now.is_there = (k.paused_place is not null)`,
  );
}

/**
 * The devices of an account, or the account itself, changed: every chat it is in learns that the lists
 * are not what they were. The application calls it in the transaction in which somebody is suspended,
 * let back in, or closes the account; a change of the device list does it by itself.
 */
export async function noteAccountMoved(tx: Tx, accountId: string): Promise<void> {
  const moved = await move(tx, queuesOf(accountId));
  await notePeopleMoved(tx, moved, [accountId]);
  await settlePause(tx, moved, accountId);
}

/**
 * Somebody came into a group, left it or has another role. In the transaction that did it. `who`: these
 * accounts and nobody else. Without it every device reads all people of the group again.
 */
export async function noteRoomMoved(
  tx: Tx,
  roomId: string,
  who: readonly string[] | null = null,
): Promise<void> {
  // index: chat_queues_room
  const moved = await move(
    tx,
    sql`(select q.id from chat_queues q where q.room_id = ${roomId}::uuid)`,
  );
  await notePeopleMoved(tx, moved, who);
  await settlePause(tx, moved, null);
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

/** So many people are told at most, those of the newest chats. The others hear of it when they look. */
const PEOPLE_TOLD = 500;
/** A device that came back is news for so long. When it has new keys months later it is not. */
const BACK_IS_NEWS_SECONDS = 24 * 3_600;

/**
 * Somebody came back with a passkey, and their device can be brought into their chats from now on. Nobody but the other one of a chat may be awake to do so. They are told that there is something to ask for, and
 * not what or of whom: everybody with an open chat of two with this person, and nobody of two who are blocked. A
 * device that was let in by another one is brought in by that one, and the others hear nothing of it: each of them may
 * ask for somebody's keys a few times a day alone. Nor do they after a fresh start: that device begins the chats anew
 * with its first text and waits for nobody, and it knows nobody yet, so that an invitation would be a request to it.
 */
export async function tellOthersOfDevice(
  tx: Tx,
  host: Pick<ProtectedHost, 'emit' | 'store'>,
  device: { accountId: string; id: string },
  now: Date,
): Promise<void> {
  const a = sql`${device.accountId}::uuid`;
  const since = at(new Date(now.getTime() - BACK_IS_NEWS_SECONDS * 1_000));
  // index: chat_identities_current, conversations_user_a, conversations_user_b, chat_queues_conversation
  const people = await tx.execute<{ id: string }>(
    sql`select p.id from conversations c
        cross join lateral (select case when c.user_a = ${a} then c.user_b else c.user_a end as id) p
        where (c.user_a = ${a} or c.user_b = ${a}) and c.status = 'active'
          and exists (select 1 from chat_identities i
                      where i.account_id = ${a} and i.state = 'current'
                        and i.list_number > 1 and i.returned_id = ${device.id}::uuid
                        and i.returned_at > ${since})
          and exists (select 1 from chat_queues q where q.conversation_id = c.id)
          and ${host.store.visibleTo(device.accountId, sql`p.id`)}
        order by c.last_message_at desc nulls last, c.id limit ${PEOPLE_TOLD}`,
    'objects',
  );
  for (const { id } of people) await host.emit(tx, { t: 'chat_devices', u: id });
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
  /** Which change gave it, by the last roster of the group; null when that has another role, or nobody. */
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
  isSuspended?: boolean;
};

/** What a device asks of the people in a chat. */
export type PeopleAsked = {
  viewer: string;
  now: Date;
  /** In a group, with a number it knows: only those of whom something moved since. */
  onlyMoved?: boolean;
};

export type PeopleInChat = {
  lists: number;
  people: PersonInChat[];
  /**
   * There when only those are named of whom something moved, and all who are invited: who of the others has
   * left since. `count`: how many are in the group then, without the invited. Whoever comes to another
   * number asks for all of them.
   */
  gone?: Uuid[];
  count?: number;
};

/** SQL: whom a group has invited, for a viewer who leads it. */
function invitedTo(queueId: string, asked: PeopleAsked | null): SQL {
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
 * open to those who lead it, also one who declined; an invitation does not raise `lists`. To them alone
 * it says who is suspended, for they take the devices out. Without a `viewer` it says all.
 */
export async function readPeople(
  db: Db | Tx,
  queueId: string,
  known: number | null,
  asked: PeopleAsked | null = null,
): Promise<PeopleInChat | null> {
  const queue = await readQueue(db, queueId);
  if (queue === null || queue.lists === known) {
    return null;
  }
  const isPart = asked?.onlyMoved === true && known !== null && queue.kind === 'group';
  // Somebody it knows may have moved once more with the very number it read, so that one counts too.
  const isNamed = isPart
    ? sql`(p.role = 'invited' or not exists (
            select 1 from chat_people said
            where said.queue_id = p.queue_id and said.account_id = p.id and said.moved < ${known}))`
    : sql`true`;
  // index: chat_queues_pkey, room_members_room, users_pkey, chat_identities_current,
  // chat_devices_account, chat_cursors_pkey, chat_key_packages_next, chat_people_pkey
  const people = await db.execute<PersonInChat>(
    sql`select p.id as account, p.role,
               (select said.since::float8 from chat_people said
                where said.queue_id = p.queue_id and said.account_id = p.id
                  and said.role = p.role) as since,
               encode(i.identity, 'hex') as identity,
               i.list_number as "listNumber", p.status not in ('active', 'suspended') as "isClosed",
               p.status = 'suspended' as "isSuspended",
               array(select k.device_id::text from chat_devices d
                     join chat_cursors k on k.device_id = d.id and k.queue_id = p.queue_id
                     where d.account_id = p.id and k.status = 'active'
                     order by k.device_id) as devices,
               array(select d.id::text from chat_devices d
                     where d.account_id = p.id and d.status = 'active' and p.role <> 'invited'
                       and (not ${hasPackage(sql`d.id`)}
                            or p.status = 'suspended'
                               and not exists (select 1 from chat_cursors k
                                               where k.queue_id = p.queue_id and k.device_id = d.id
                                                 and k.status = 'active'))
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
        where ${isNamed}
        order by p.id`,
    'objects',
  );
  const told = (await mayHearOfAll(db, queue, asked)) ? people : people.map(withoutSuspension);
  return isPart
    ? { lists: queue.lists, people: told, ...(await readGone(db, queueId, known)) }
    : { lists: queue.lists, people: told };
}

/** Whoever leads a group hears who is suspended, and nobody else in it. */
async function mayHearOfAll(
  db: Db | Tx,
  { kind, roomId }: Queue,
  asked: PeopleAsked | null,
): Promise<boolean> {
  if (asked === null || kind !== 'group') {
    return true;
  }
  // index: room_members_pkey
  const [lead] = await db.execute<{ one: number }>(
    sql`select 1 as one from room_members
        where room_id = ${roomId}::uuid and user_id = ${asked.viewer}::uuid
          and status = 'active' and role in ('owner', 'admin')`,
    'objects',
  );
  return lead !== undefined;
}

/** Somebody who is gone for good is no secret: that one is not suspended. */
function withoutSuspension({ isSuspended, ...person }: PersonInChat): PersonInChat {
  return person.isClosed ? { ...person, isSuspended: isSuspended === true } : person;
}

/** Who has left a group since a number of `lists`, and how many are in it. */
async function readGone(
  db: Db | Tx,
  queueId: string,
  known: number,
): Promise<{ gone: Uuid[]; count: number }> {
  // index: chat_people_pkey, chat_queues_pkey, room_members_pkey
  const gone = await db.execute<{ id: string }>(
    sql`select p.account_id as id from chat_people p join chat_queues q on q.id = p.queue_id
        where p.queue_id = ${queueId}::uuid and p.moved >= ${known}
          and not exists (select 1 from room_members m
                          where m.room_id = q.room_id and m.user_id = p.account_id
                            and m.status = 'active')
        order by 1`,
    'objects',
  );
  // index: chat_queues_pkey, room_members_room
  const [inside] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from chat_queues q join room_members m on m.room_id = q.room_id
        where q.id = ${queueId}::uuid and m.status = 'active'`,
    'objects',
  );
  return { gone: gone.map(({ id }) => id), count: inside?.n ?? 0 };
}
