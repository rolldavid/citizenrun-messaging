import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { DeviceRef, EnvelopeKind, Hash, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { idArray } from '../store/sql.ts';
import type { ProtectedHost } from './host.ts';
import { bytesOfHex, bytesParam, hexOf } from './bytes.ts';
import { isShown, namedRequests, peopleOf } from './queues.ts';
import type { Queue } from './queues.ts';
import { readPieces, treeBytesMax } from './trees.ts';
import type { StoredPiece } from './trees.ts';

// What a device takes out of its chats: the list of them, what waits in many at once, its invitation;
// and what it says to that. A device reads a chat while its account is in it, and it is either in the
// group or was and has something left to read.

/** About as much as one answer holds; the one envelope that goes over it still comes along. */
const ANSWER_BYTES = 1024 * 1024;
/** Envelopes of one chat in one answer, so that small ones do not fill it for ever. */
const ENVELOPES_PER_CHAT = 200;
export const QUEUES_PAGE = 100;
/** Devices named for one chat that ask to be taken in again. The others follow. */
const REJOINS_PER_CHAT = 8;
/** About as much as their packages have in one page. Each chat of it has one named before any has two. */
const REJOIN_BYTES = 1.5 * 1024 * 1024;

export type QueueOfDevice = Pick<
  Queue,
  'id' | 'kind' | 'conversationId' | 'roomId' | 'period' | 'epoch' | 'head' | 'ended' | 'lists'
> & {
  /** The lowest number of the next period, since a restore and until one was begun. Null: the one after. */
  nextPeriod: number | null;
  /** Up to where this device has said that it read. */
  fetched: number;
  /** False: another device still has to bring this one in, or it begins a new period. */
  isInside: boolean;
  /** A welcome waits for this device at that place. */
  invitedAt: number | null;
  /** Somebody asks, and this person has not answered. */
  isRequest: boolean;
  /** In a chat of two: the other one. */
  person: Uuid | null;
  /** The newest message this person has read, and the other one, by their ids. */
  read: Uuid | null;
  otherRead: Uuid | null;
  /** This person deleted the chat up to that place. */
  cleared: number;
  /** No text came since. */
  isCleared: boolean;
  /** Devices that ask to be taken in again, for whoever makes the next change. */
  rejoins: (DeviceRef & { package: Uint8Array })[];
};

type Numbered = 'epoch' | 'head' | 'ended' | 'lists' | 'fetched' | 'cleared';

/** SQL: whether somebody sees the account of an expression now; nobody sees a person they blocked. */
type Sees = ProtectedHost['store']['visibleTo'];

/**
 * The chats of an account as one of its devices finds them, by id. A request that this person declined
 * is not among them, and who sent it is told nothing. Nor is one with somebody blocked, for either of
 * the two, until the block is over. Of the requests that wait for an answer some twenty are named.
 */
export async function readQueues(
  db: Db | Tx,
  input: { accountId: string; deviceId: string; after: Uuid | null; sees: Sees },
): Promise<{ queues: QueueOfDevice[]; next: Uuid | null; moreRequests: boolean }> {
  const { after } = input;
  const { ids, isMore } = await namedRequests(db, input);
  const found = await readSome(
    db,
    input,
    sql`(${after}::uuid is null or q.id > ${after}::uuid)
        and (other.is_waiting is not true or q.id = any(${idArray(ids)}))`,
  );
  const queues = found.slice(0, QUEUES_PAGE);
  const next = found.length > QUEUES_PAGE ? (queues.at(-1)?.id ?? null) : null;
  return { queues, next, moreRequests: isMore };
}

/** One of them; null when it is not among them. */
export async function readQueueOfDevice(
  db: Db | Tx,
  input: { accountId: string; deviceId: string; queueId: string; sees: Sees },
): Promise<QueueOfDevice | null> {
  const [found] = await readSome(db, input, sql`q.id = ${input.queueId}::uuid`);
  return found ?? null;
}

async function readSome(
  db: Db | Tx,
  input: { accountId: string; deviceId: string; sees: Sees },
  which: SQL,
): Promise<QueueOfDevice[]> {
  const a = sql`${input.accountId}::uuid`;
  const d = sql`${input.deviceId}::uuid`;
  // index: chat_queues_account, conversations_user_a, conversations_user_b, room_members_user,
  // chat_cursors_pkey, chat_welcomes_device, conversations_pkey, chat_people_pkey
  const rows = await db.execute<
    Omit<QueueOfDevice, Numbered | 'invitedAt' | 'rejoins'> &
      Record<Numbered, string> & { invitedAt: string | null }
  >(
    sql`with mine as (
          select q.id from chat_queues q where q.account_id = ${a}
          union all
          select q.id from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_a = ${a} and (c.status <> 'declined' or c.requested_by = ${a})
          union all
          select q.id from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_b = ${a} and (c.status <> 'declined' or c.requested_by = ${a})
          union all
          select q.id from room_members m join rooms r on r.id = m.room_id
          join chat_queues q on q.room_id = m.room_id
          where m.user_id = ${a} and m.status = 'active' and r.state <> 'hidden')
        select q.id, q.kind, q.conversation_id as "conversationId", q.room_id as "roomId", q.period,
               q.next_period as "nextPeriod", q.epoch, q.head_place as head, q.ended_place as ended, q.lists,
               coalesce(k.fetched_place, 0) as fetched,
               coalesce(k.status = 'active', false) as "isInside",
               (select max(w.place) from chat_welcomes w
                where w.device_id = ${d} and w.queue_id = q.id) as "invitedAt",
               coalesce(other.is_waiting, false) as "isRequest",
               other.id as person, said.read_message as read, coalesce(said.cleared_place, 0) as cleared,
               coalesce(said.cleared_place, 0) > 0 and q.last_text <= said.cleared_place as "isCleared",
               case when other.is_active then theirs.read_message end as "otherRead"
        from mine join chat_queues q on q.id = mine.id
        left join chat_cursors k on k.queue_id = q.id and k.device_id = ${d}
        left join lateral (
          select two.id, two.status = 'active' as is_active, two.is_waiting,
                 ${input.sees(input.accountId, sql`two.id`)} as is_open
          from (select case when c.user_a = ${a} then c.user_b else c.user_a end as id, c.status,
                       c.status = 'request' and c.requested_by <> ${a} as is_waiting
                from conversations c where c.id = q.conversation_id) two) other on true
        left join chat_people said on said.queue_id = q.id and said.account_id = ${a}
        left join chat_people theirs on theirs.queue_id = q.id and theirs.account_id = other.id
        where (${which}) and other.is_open is distinct from false
        order by q.id limit ${QUEUES_PAGE + 1}`,
    'objects',
  );
  const asking = await readRejoins(
    db,
    rows.flatMap(({ id, isInside }) => (isInside ? [id] : [])),
  );
  return rows.map((row) => ({
    ...row,
    epoch: Number(row.epoch),
    head: Number(row.head),
    ended: Number(row.ended),
    lists: Number(row.lists),
    fetched: Number(row.fetched),
    cleared: Number(row.cleared),
    invitedAt: row.invitedAt === null ? null : Number(row.invitedAt),
    rejoins: asking.get(row.id) ?? [],
  }));
}

async function readRejoins(
  db: Db | Tx,
  queueIds: readonly string[],
): Promise<Map<string, QueueOfDevice['rejoins']>> {
  // index: chat_cursors_rejoin, chat_devices_pkey
  const rows = await db.execute<QueueOfDevice['rejoins'][number] & { queueId: string }>(
    sql`select sized.queue_id as "queueId", sized.account_id as account, sized.device_id as device,
               sized.rejoin_package as package
        from (
          select asked.*, sum(octet_length(asked.rejoin_package))
                            over (order by asked.turn, asked.queue_id)
                            - octet_length(asked.rejoin_package) as before
          from unnest(${idArray(queueIds)}) queue (id)
          cross join lateral (
            select k.queue_id, k.device_id, k.rejoin_package, d.account_id,
                   row_number() over (order by k.device_id) as turn
            from chat_cursors k join chat_devices d on d.id = k.device_id and d.status = 'active'
            where k.queue_id = queue.id and k.rejoin_package is not null and k.status = 'active'
            order by k.device_id limit ${REJOINS_PER_CHAT}) asked) sized
        where sized.before < ${REJOIN_BYTES} order by sized.queue_id, sized.device_id`,
    'objects',
  );
  const byQueue = new Map<string, QueueOfDevice['rejoins']>();
  for (const { queueId, ...asked } of rows) {
    byQueue.set(queueId, [...(byQueue.get(queueId) ?? []), asked]);
  }
  return byQueue;
}

/** SQL: the queues among `ids` that this device may read, with its cursor as `k`. */
function readable(input: { accountId: string; deviceId: string }, ids: readonly string[]) {
  // index: chat_queues_pkey, chat_cursors_pkey, chat_devices_pkey
  return sql`chat_queues q
    join chat_cursors k on k.queue_id = q.id and k.device_id = ${input.deviceId}::uuid
    join chat_devices own_device on own_device.id = k.device_id and own_device.status = 'active'
    where q.id = any(${idArray(ids)})
      and exists (select 1 from ${peopleOf(sql`q`)} p
                  where p.account_id = ${input.accountId}::uuid)
      and not exists (select 1 from conversations c
                      where c.id = q.conversation_id and c.status = 'declined'
                        and c.requested_by <> ${input.accountId}::uuid)`;
}

export type StoredEnvelope = {
  place: number;
  period: number;
  epoch: number;
  kind: EnvelopeKind;
  message: Uuid | null;
  /** Null for a start, once its author took it away, and when it is not for this device. */
  bytes: Uint8Array | null;
  /** Which device sent a change of a group or began its period. Null for all else, and when the account is gone. */
  sender: DeviceRef | null;
  createdAt: Date;
};

export type Waiting = {
  chat: Uuid;
  envelopes: StoredEnvelope[];
  head: number;
  /** Places up to here are gone. */
  ended: number;
  /** Whether a change was among those that are gone and were never read. */
  lostChange: boolean;
};

/**
 * What waits after the given places, for many chats in one answer of about 1 MB. A chat that did not fit
 * in, or only in part, is asked for again from where it is: `more` says so.
 */
export async function readEnvelopes(
  db: Db,
  input: {
    accountId: string;
    deviceId: string;
    queues: readonly { chat: Uuid; after: number }[];
  },
): Promise<{ queues: Waiting[]; more: boolean }> {
  const asked = new Map(input.queues.map(({ chat, after }) => [chat, after]));
  const states = await db.execute<{
    chat: string;
    head: string;
    ended: string;
    endedChange: string;
    /** Texts from the time of a suspension. Their places are named, and nothing else of them. */
    skipped: string;
    /** Where this device came in. What was before is not even named. */
    came: string;
    /** The person deleted the chat up to here. Of texts before it, too, the places alone are named. */
    cleared: string;
  }>(
    sql`select q.id as chat, q.head_place as head, q.ended_place as ended,
               q.ended_change as "endedChange", k.skipped::text as skipped,
               k.came_place as came,
               coalesce((select said.cleared_place from chat_people said
                         where said.queue_id = q.id and said.account_id = ${input.accountId}::uuid),
                        0) as cleared
        from ${readable(input, [...asked.keys()])} and ${isShown(sql`q`)}`,
    'objects',
  );
  const byChat = new Map(states.map((state) => [state.chat, state]));
  const queues: Waiting[] = [];
  let left = ANSWER_BYTES;
  let more = false;
  for (const [chat, after] of asked) {
    const state = byChat.get(chat);
    if (state === undefined) {
      continue;
    }
    if (left <= 0) {
      more = true;
      break;
    }
    // The sizes first, so that no more is read than goes out.
    // index: chat_envelopes_pkey, chat_devices_pkey
    const rows = await db.execute<
      Omit<StoredEnvelope, 'place' | 'epoch' | 'sender' | 'createdAt'> & {
        senderAccount: string | null;
        senderDevice: string | null;
        place: string;
        epoch: string;
        createdAt: PgInstant;
      }
    >(
      sql`with sized as (
            select place, sum(coalesce(octet_length(bytes), 0) + 64) over (order by place)
                            - (coalesce(octet_length(bytes), 0) + 64) as before
            from (select place, bytes from chat_envelopes
                  where queue_id = ${chat}::uuid and place > ${after} and place >= ${state.came}
                  order by place limit ${ENVELOPES_PER_CHAT}) first)
          select e.place, e.period, e.epoch, e.kind,
                 case when kept.is_given then e.message_id end as message,
                 case when kept.is_given then e.bytes end as bytes, e.created_at as "createdAt",
                 d.account_id as "senderAccount", d.id as "senderDevice"
          from chat_envelopes e
          left join chat_devices d on d.id = e.sender_id
          cross join lateral (select e.kind <> 'text' or (e.place > ${state.cleared}
                                and not e.place <@ ${state.skipped}::int8multirange)
                                as is_given) kept
          join sized on sized.place = e.place and sized.before < ${left}
          where e.queue_id = ${chat}::uuid order by e.place`,
      'objects',
    );
    const envelopes = rows.map(({ senderAccount: account, senderDevice: device, ...row }) => ({
      ...row,
      sender: account === null || device === null ? null : { account, device },
      place: Number(row.place),
      epoch: Number(row.epoch),
      createdAt: toDate(row.createdAt),
    }));
    for (const { bytes } of envelopes) {
      left -= (bytes?.length ?? 0) + 64;
    }
    const last = envelopes.at(-1)?.place ?? after;
    // Something may have come since the first look: the head is never behind what is handed out.
    const head = Math.max(Number(state.head), last);
    const ended = Number(state.ended);
    more = more || last < head;
    queues.push({ chat, envelopes, head, ended, lostChange: Number(state.endedChange) > after });
  }
  return { queues, more };
}

/** Notes up to where this device has read many chats. Never back, and never beyond what there is. */
export async function noteFetched(
  tx: Tx,
  input: { deviceId: string; queues: readonly { chat: Uuid; place: number }[] },
): Promise<void> {
  const { deviceId, queues } = input;
  // Held in the order of the chats, for two tabs may say it at once.
  // index: chat_cursors_pkey, chat_queues_pkey
  await tx.execute<never>(
    sql`with said as (
          select queue_id, max(place) as place
          from unnest(${sql.param(queues.map(({ chat }) => chat))}::uuid[],
                      ${sql.param(queues.map(({ place }) => place))}::bigint[]) s (queue_id, place)
          group by queue_id
        ), held as (
          select k.queue_id from chat_cursors k join said on said.queue_id = k.queue_id
          where k.device_id = ${deviceId}::uuid order by k.queue_id for no key update of k
        )
        update chat_cursors k set fetched_place = least(said.place, q.head_place)
        from said, held, chat_queues q
        where k.device_id = ${deviceId}::uuid and k.queue_id = said.queue_id
          and held.queue_id = k.queue_id and q.id = k.queue_id
          and k.fetched_place < least(said.place, q.head_place)`,
  );
}

export type StoredInvitation = {
  place: number;
  welcome: Uint8Array;
  /** What this device alone needs beside it. */
  secrets: Uint8Array;
  roster: Uint8Array;
  tree: StoredPiece[];
};

/**
 * What waits for this device at that place; null when it took it already or was never invited, and when
 * its tree is larger than any of such a chat can be.
 */
export async function readInvitation(
  db: Db | Tx,
  input: { accountId: string; deviceId: string; queueId: string; place: number },
): Promise<StoredInvitation | null> {
  const { queueId, place } = input;
  // index: chat_welcomes_pkey, chat_invitations_pkey
  const [row] = await db.execute<
    Omit<StoredInvitation, 'place' | 'tree'> & { tree: Uint8Array[]; kind: Queue['kind'] }
  >(
    sql`select i.welcome, own.secrets, i.roster, i.tree, q.kind
        from chat_welcomes own join chat_queues q on q.id = own.queue_id
        join chat_invitations i on i.queue_id = own.queue_id and i.place = own.place
        where own.queue_id = ${queueId}::uuid and own.place = ${place}
          and own.device_id = ${input.deviceId}::uuid
          and exists (select 1 from ${readable(input, [queueId])}) and ${isShown(sql`q`)}`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  const { kind, ...own } = row;
  const tree = await readPieces(db, own.tree.map(hexOf), treeBytesMax(kind));
  return tree === null ? null : { ...own, place, tree };
}

/** The device has stored its invitation. With the last device of a change the rest of it goes. */
export async function noteInvitationTaken(
  tx: Tx,
  input: { deviceId: string; queueId: string; place: number },
): Promise<void> {
  const { deviceId, queueId, place } = input;
  // Held first: of two who are the last, the second one sees that the first has gone.
  // index: chat_invitations_pkey
  await tx.execute<never>(
    sql`select 1 from chat_invitations
        where queue_id = ${queueId}::uuid and place = ${place} for update`,
  );
  // index: chat_welcomes_pkey
  await tx.execute<never>(
    sql`delete from chat_welcomes
        where queue_id = ${queueId}::uuid and place = ${place} and device_id = ${deviceId}::uuid`,
  );
  await tx.execute<never>(
    sql`delete from chat_invitations i
        where i.queue_id = ${queueId}::uuid and i.place = ${place}
          and not exists (select 1 from chat_welcomes w
                          where w.queue_id = i.queue_id and w.place = i.place)`,
  );
}

/**
 * The author's device takes a text away for whoever has not fetched it: it alone has the token, whose
 * hash came with the text. The answer is the same whether there was anything, so it tells nothing.
 */
export async function removeText(
  tx: Tx,
  input: {
    accountId: string;
    deviceId: string;
    queueId: string;
    message: string;
    /** SHA-384 of the token. */
    tokenHash: Hash;
  },
): Promise<void> {
  const { queueId, message, tokenHash } = input;
  // index: chat_envelopes_message
  const removed = await tx.execute<never>(
    sql`update chat_envelopes e set bytes = null
        where e.queue_id = ${queueId}::uuid and e.message_id = ${message}::uuid
          and e.remove_hash = ${bytesParam(bytesOfHex(tokenHash))}
          and exists (select 1 from ${readable(input, [queueId])})`,
  );
  if (removed.rowCount === 1) {
    // index: chat_sealed_files_message
    await tx.execute<never>(
      sql`update chat_sealed_files set state = 'gone'
          where message_id = ${message}::uuid and queue_id = ${queueId}::uuid and state = 'used'`,
    );
  }
}

/** Where a message is stored, for somebody in its chat, however old its id is. Null: nowhere. */
export async function readMessagePlace(
  db: Db | Tx,
  input: { accountId: string; message: string },
): Promise<number | null> {
  // index: chat_envelopes_message
  const [row] = await db.execute<{ place: string }>(
    sql`select e.place from chat_envelopes e join chat_queues q on q.id = e.queue_id
        where e.message_id = ${input.message}::uuid and ${isShown(sql`q`)}
          and exists (select 1 from ${peopleOf(sql`q`)} p
                      where p.account_id = ${input.accountId}::uuid)
        order by e.queue_id limit 1`,
    'objects',
  );
  return row === undefined ? null : Number(row.place);
}
