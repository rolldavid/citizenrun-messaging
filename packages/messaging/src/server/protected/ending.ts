import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { idArray } from '../store/sql.ts';
import { after } from './bytes.ts';
import { peopleOf } from './queues.ts';

// What goes by itself. An envelope is kept until every device that may read it has fetched it, and 60
// days at most. The application runs these from time to time; each part is a short transaction.

const { envelopesKeptSeconds, requestLastsSeconds } = PROTECTED_LIMITS;
/** A pairing is still read for a while after its time, by the device that was let in. */
const PAIRING_KEPT_SECONDS = 3_600;

/**
 * Ends what is over in the next chats after `after`, in the order of their ids. Null as `next`: these
 * were the last. While somebody has not answered a request its texts only go by their age, for they are
 * counted; and the same after a decline, which who asked is not to notice.
 */
export async function endEnvelopes(
  tx: Tx,
  input: { now: Date; after: Uuid | null; chats: number },
): Promise<{ next: Uuid | null; ended: number }> {
  const { now, chats } = input;
  const old = at(after(now, -envelopesKeptSeconds));
  // Somebody suspended is waited for, and nobody who left the room.
  // index: chat_queues_unswept, chat_cursors_pkey, chat_devices_pkey, chat_envelopes_pkey, room_members_pkey
  const page = await tx.execute<{ id: string; upTo: string | null }>(
    sql`select q.id, greatest(
               (select max(e.place) from chat_envelopes e
                where e.queue_id = q.id and e.created_at < ${old}),
               case when not exists (select 1 from conversations c
                                     where c.id = q.conversation_id
                                       and c.status in ('request', 'declined'))
                    then coalesce(
                      (select min(k.fetched_place) from chat_cursors k
                       join chat_devices d on d.id = k.device_id and d.status = 'active'
                       where k.queue_id = q.id
                         and ((k.paused_place is not null and q.room_id is not null
                               and exists (select 1 from room_members m
                                           where m.room_id = q.room_id and m.user_id = d.account_id
                                             and m.status = 'active'))
                              or exists (select 1 from ${peopleOf(sql`q`)} p
                                         where p.account_id = d.account_id))),
                      q.head_place) end) as "upTo"
        from chat_queues q
        where q.ended_place < q.head_place
          and (${input.after}::uuid is null or q.id > ${input.after}::uuid)
        order by q.id limit ${chats}`,
    'objects',
  );
  const next = page.length < chats ? null : (page.at(-1)?.id ?? null);
  const due = page.flatMap(({ id, upTo }) => (upTo === null ? [] : [{ id, upTo: Number(upTo) }]));
  if (due.length === 0) {
    return { next, ended: 0 };
  }
  const ids = due.map(({ id }) => id);
  const places = due.map(({ upTo }) => upTo);
  await tx.execute<never>(
    sql`select 1 from chat_queues where id = any(${idArray(ids)}) order by id for no key update`,
  );
  // A place only ever moves on, so what was looked at before the rows were held still counts.
  await tx.execute<never>(
    sql`update chat_queues q
        set ended_place = upto.place,
            ended_change = greatest(q.ended_change, coalesce(
              (select max(e.place) from chat_envelopes e
               where e.queue_id = q.id and e.place <= upto.place and e.kind <> 'text'), 0))
        from unnest(${sql.param(ids)}::uuid[], ${sql.param(places)}::bigint[]) upto (id, place)
        where q.id = upto.id and q.ended_place < upto.place`,
  );
  const gone = await tx.execute<never>(
    sql`delete from chat_envelopes e using chat_queues q
        where q.id = any(${idArray(ids)}) and e.queue_id = q.id and e.place <= q.ended_place`,
  );
  return { next, ended: gone.rowCount ?? 0 };
}

export type Dropped = {
  proofs: number;
  pairings: number;
  packages: number;
  invitations: number;
  requests: number;
};

/** Takes away what has run out, at most `limit` rows of each kind. */
export async function dropExpired(tx: Tx, input: { now: Date; limit: number }): Promise<Dropped> {
  const { now, limit } = input;
  const count = async (work: ReturnType<typeof sql>): Promise<number> =>
    (await tx.execute<never>(work)).rowCount ?? 0;
  // index: chat_device_proofs_expires
  const proofs = await count(
    sql`delete from chat_device_proofs where session_id in (
          select session_id from chat_device_proofs where expires_at < ${at(now)}
          order by expires_at limit ${limit} for update skip locked)`,
  );
  // index: chat_pairings_expires
  const pairings = await count(
    sql`delete from chat_pairings where id in (
          select id from chat_pairings where expires_at < ${at(after(now, -PAIRING_KEPT_SECONDS))}
          order by expires_at limit ${limit} for update skip locked)`,
  );
  // index: chat_key_packages_expires
  const packages = await count(
    sql`delete from chat_key_packages where id in (
          select id from chat_key_packages where expires_at < ${at(now)}
          order by expires_at limit ${limit} for update skip locked)`,
  );
  // A device that never took its invitation has not the keys, and asks to be taken in again.
  // index: chat_invitations_age
  const invitations = await count(
    sql`delete from chat_invitations i using (
          select queue_id, place from chat_invitations
          where created_at < ${at(after(now, -envelopesKeptSeconds))}
          order by created_at limit ${limit} for update skip locked) old
        where i.queue_id = old.queue_id and i.place = old.place`,
  );
  const requests = await dropRequests(tx, input);
  return { proofs, pairings, packages, invitations, requests };
}

/**
 * Ends the requests of two people that got no yes in their time, those that were declined with the
 * others. The conversation goes too, unless it holds readable messages of before: a request that is over
 * is in nobody's list, and whoever asks again is counted like the first time.
 */
async function dropRequests(tx: Tx, input: { now: Date; limit: number }): Promise<number> {
  const { now, limit } = input;
  // A conversation is held before its chat, everywhere. index: chat_queues_age, conversations_pkey
  const old = await tx.execute<{ id: string }>(
    sql`select c.id from chat_queues q join conversations c on c.id = q.conversation_id
        where q.created_at < ${at(after(now, -requestLastsSeconds))}
          and c.status in ('request', 'declined')
        order by q.created_at limit ${limit} for update of c skip locked`,
    'objects',
  );
  if (old.length === 0) {
    return 0;
  }
  const ids = idArray(old.map(({ id }) => id));
  // index: chat_queues_conversation
  await tx.execute<never>(sql`delete from chat_queues where conversation_id = any(${ids})`);
  // index: conversations_pkey, messages_thread
  await tx.execute<never>(
    sql`delete from conversations c where c.id = any(${ids})
          and not exists (select 1 from messages m where m.conversation_id = c.id)`,
  );
  return old.length;
}

/** Takes away the places in groups of devices that are no more, once the group has none of their keys. */
export async function dropLeftCursors(tx: Tx, limit: number): Promise<number> {
  // index: chat_cursors_out, chat_devices_pkey
  const gone = await tx.execute<never>(
    sql`delete from chat_cursors k using (
          select queue_id, device_id from chat_cursors o
          where o.status = 'out'
            and not exists (select 1 from chat_devices d
                            where d.id = o.device_id and d.status = 'active')
          order by queue_id, device_id limit ${limit} for update skip locked) left_over
        where k.queue_id = left_over.queue_id and k.device_id = left_over.device_id`,
  );
  return gone.rowCount ?? 0;
}
