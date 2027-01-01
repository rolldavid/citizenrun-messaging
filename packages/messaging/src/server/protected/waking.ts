import { sql } from 'drizzle-orm';
import type { Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { idArray } from '../store/sql.ts';
import type { ProtectedHost } from './host.ts';
import { isShown, peopleOf } from './queues.ts';

// Whom to wake, and who may see what. A job that wakes names a person and never a chat, so that a table
// of jobs does not say who wrote to whom.

/** SQL: this account has muted the chat of the row `q`. */
const mutedBy = (account: ReturnType<typeof sql>) =>
  // index: conversation_members_pkey, room_members_pkey
  sql`(exists (select 1 from conversation_members own
               where own.conversation_id = q.conversation_id and own.user_id = ${account} and own.muted)
       or exists (select 1 from room_members own
                  where own.room_id = q.room_id and own.user_id = ${account} and own.muted))`;

/** The people of a chat who are told of a text: all but its author and those who muted the chat. */
export async function peopleToWake(
  tx: Tx,
  input: { queueId: string; from: string },
): Promise<Uuid[]> {
  // index: chat_queues_pkey
  const rows = await tx.execute<{ id: string }>(
    sql`select p.account_id as id from chat_queues q cross join lateral ${peopleOf(sql`q`)} p
        where q.id = ${input.queueId}::uuid and p.account_id <> ${input.from}::uuid
          and ${isShown(sql`q`)}
          and not ${mutedBy(sql`p.account_id`)}
        order by 1`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

/**
 * The sessions of a person's devices for which a text waits, in a chat that is neither muted nor a
 * request without an answer. Looked at when the push goes out: what was read meanwhile wakes nobody.
 */
export async function sessionsToWake(db: Db | Tx, accountId: string): Promise<Uuid[]> {
  const a = sql`${accountId}::uuid`;
  // index: chat_devices_account, chat_cursors_device, chat_queues_pkey, chat_envelopes_pkey,
  // chat_people_pkey
  const rows = await db.execute<{ id: string }>(
    sql`select d.session_id as id from chat_devices d
        where d.account_id = ${a} and d.status = 'active' and d.session_id is not null
          and exists (
            select 1 from chat_cursors k join chat_queues q on q.id = k.queue_id
            left join conversations c on c.id = q.conversation_id
            where k.device_id = d.id and k.fetched_place < q.head_place
              and (c.id is null or c.status = 'active') and ${isShown(sql`q`)}
              and exists (select 1 from ${peopleOf(sql`q`)} p where p.account_id = ${a})
              and not ${mutedBy(a)}
              and exists (select 1 from chat_envelopes e
                          where e.queue_id = q.id and e.place > greatest(k.fetched_place,
                                  (select mine.cleared_place from chat_people mine
                                   where mine.queue_id = q.id and mine.account_id = ${a}))
                            and e.kind = 'text' and e.bytes is not null
                            and not e.place <@ k.skipped))
        order by d.created_at, d.id`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

/**
 * Of these accounts those who are in a chat with this one now. A chat of two with a block between them
 * does not count; in a group everybody needs the lists of all.
 */
export async function peopleShared(
  db: Db | Tx,
  input: {
    accountId: string;
    people: readonly string[];
    sees: ProtectedHost['store']['visibleTo'];
  },
): Promise<Set<Uuid>> {
  const { accountId, sees } = input;
  const a = sql`${accountId}::uuid`;
  // index: chat_queues_account, conversations_user_a, conversations_user_b, chat_queues_conversation,
  // room_members_user, chat_queues_room
  const rows = await db.execute<{ id: string }>(
    sql`with chats as (
          select q.* from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_a = ${a} and ${sees(accountId, sql`c.user_b`)}
          union all
          select q.* from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_b = ${a} and ${sees(accountId, sql`c.user_a`)}
          union all
          select q.* from room_members m join chat_queues q on q.room_id = m.room_id
          where m.user_id = ${a} and m.status = 'active' and ${isShown(sql`q`)})
        select distinct p.account_id as id from chats q cross join lateral ${peopleOf(sql`q`)} p
        where p.account_id = any(${idArray(input.people)})`,
    'objects',
  );
  return new Set(rows.map(({ id }) => id));
}

/** Of these accounts those who are in the chat now, for the servers that hold their open sockets. */
export async function peopleAmong(
  db: Db | Tx,
  input: { queueId: string; people: readonly string[] },
): Promise<Uuid[]> {
  // index: chat_queues_pkey
  const rows = await db.execute<{ id: string }>(
    sql`select p.account_id as id from chat_queues q cross join lateral ${peopleOf(sql`q`)} p
        where q.id = ${input.queueId}::uuid and p.account_id = any(${idArray(input.people)})
          and ${isShown(sql`q`)}`,
    'objects',
  );
  return rows.map(({ id }) => id);
}
