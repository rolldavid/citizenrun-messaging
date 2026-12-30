import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db, Tx } from './database.ts';
import type { Host } from './host.ts';
import { idList, instantParam } from './params.ts';

// How the text of direct messages ends: some days after it was removed, and with an account. Nothing
// here reads a word. The objects of what a message carried go before the row that names them. What a
// report or a court still needs, the application says.

/** Every object of `messages m` with its attachment `a`, for whoever deletes them. */
const OBJECT_KEYS = sql`array_remove(array[m.media_key, m.media->>'thumb_key', a.thumb_key, a.poster_key], null)`;

async function countOf(db: Db | Tx, statement: SQL): Promise<number> {
  const rows = await db.execute<{ n: number }>(
    sql`with changed as (${statement}) select count(*)::int as n from changed`,
    'objects',
  );
  return rows[0]?.n ?? 0;
}

/**
 * Holds the conversations of these messages, in id order. Who stores a report or asks for a legal hold
 * takes the same lock first, so what is asked in a statement after this one is still true when it writes.
 */
async function lockConversationsOf(tx: Tx, messageIds: readonly string[]): Promise<void> {
  // index: messages_pkey, conversations_pkey
  await tx.execute<never>(
    sql`select 1 from conversations
        where id in (select conversation_id from messages where id = any(${idList(messageIds)}))
        order by id for no key update`,
  );
}

/**
 * With an account that goes, before the application asks for the last time what is still needed: holds
 * every conversation the person is in, so that a report on one is stored by then or finds it gone.
 */
export async function lockConversationsWith(tx: Tx, userId: string): Promise<void> {
  // index: conversations_user_a, conversations_user_b, conversations_pkey
  await tx.execute<never>(
    sql`select 1 from conversations
        where user_a = ${userId}::uuid or user_b = ${userId}::uuid
        order by id for no key update`,
  );
}

/**
 * With an account that goes: the messages that share its card are removed and name it no more, and so
 * does the preview of a conversation that ended with one.
 */
export async function clearSharedUserMessages(tx: Tx, userId: string): Promise<number> {
  // index: messages_shared_user
  const changed = await tx.execute<{ id: string; conversation_id: string }>(
    sql`update messages
        set shared_type = null, shared_id = null, deleted_at = coalesce(deleted_at, now())
        where shared_type = 'user' and shared_id = ${userId}::uuid
        returning id, conversation_id`,
    'objects',
  );
  if (changed.length > 0) {
    const conversationIds = changed.map((row) => row.conversation_id);
    const messageIds = changed.map((row) => row.id);
    await tx.execute(
      sql`update conversations set last_preview = null
          where (id, last_message_id) in (
            select * from unnest(${idList(conversationIds)}, ${idList(messageIds)}))`,
    );
  }
  return changed.length;
}

/**
 * With an account that goes: of each conversation in which a report keeps something, every message but
 * the kept ones is deleted, and what the conversation says of its newest one.
 */
export async function trimHeldConversations(
  tx: Tx,
  args: { conversationIds: readonly string[]; messageIds: readonly string[] },
): Promise<void> {
  if (args.conversationIds.length === 0) {
    return;
  }
  // index: messages_thread
  await tx.execute(
    sql`delete from messages
        where conversation_id = any(${idList(args.conversationIds)})
          and id <> all(${idList(args.messageIds)})`,
  );
  // index: conversations_pkey
  await tx.execute(
    sql`update conversations
        set last_message_at = null, last_message_id = null, last_sender_id = null,
            last_preview = null
        where id = any(${idList(args.conversationIds)})`,
  );
}

/**
 * Hands the conversations one person is in to another account, with the messages they sent. The read
 * marker, the mute and the time at which they cleared it begin anew.
 */
export async function reassignConversations(
  tx: Tx,
  args: { conversationIds: readonly string[]; from: string; to: string },
): Promise<void> {
  if (args.conversationIds.length === 0) {
    return;
  }
  const ids = idList(args.conversationIds);
  const { from, to } = args;
  // The pair is stored in uuid order, so both columns are written again.
  // index: conversations_pkey
  await tx.execute(
    sql`update conversations c
        set user_a = least(n.other, ${to}::uuid), user_b = greatest(n.other, ${to}::uuid),
            requested_by = case when c.requested_by = ${from}::uuid then ${to}::uuid
                                else c.requested_by end
        from (select id, case when user_a = ${from}::uuid then user_b else user_a end as other
              from conversations
              where id = any(${ids}) and ${from}::uuid in (user_a, user_b)) n
        where c.id = n.id`,
  );
  // index: conversation_members_pkey
  await tx.execute(
    sql`update conversation_members
        set user_id = ${to}::uuid, last_read_id = null, muted = false, cleared_at = null
        where conversation_id = any(${ids}) and user_id = ${from}::uuid`,
  );
  // index: messages_thread
  await tx.execute(
    sql`update messages set sender_id = ${to}::uuid
        where conversation_id = any(${ids}) and sender_id = ${from}::uuid`,
  );
}

export function directEndings({ keeps }: Pick<Host, 'keeps'>) {
  const noHold = sql`not ${keeps.holdOnDirect(sql`m`)}`;

  /** SQL: message `m` was removed before `removedBefore`, and no report or court needs its content. */
  function purgeable(removedBefore: Date): SQL {
    // The first test must imply the predicate of the index messages_purge.
    return sql`m.deleted_at is not null
      and m.deleted_at < ${instantParam(removedBefore)}
      and not ${keeps.reportOnDirect(sql`m`)}
      and ${noHold}`;
  }

  /** Removed messages whose content may now be cleared, with their object keys. */
  async function selectPurgeableRemovedMessages(
    db: Db,
    args: { removedBefore: Date; limit: number },
  ): Promise<Array<{ id: string; objectKeys: string[] }>> {
    // The predicate leaves out `media is not null`: it must imply the index predicate, and media is
    // never set without media_key.
    // index: messages_purge
    const rows = await db.execute<{ id: string; keys: string[] }>(
      sql`select m.id, ${OBJECT_KEYS} as keys
          from messages m left join chat_attachments a on a.message_id = m.id
          where (m.body is not null or m.media_key is not null)
            and ${purgeable(args.removedBefore)}
          order by m.deleted_at
          limit ${args.limit}`,
      'objects',
    );
    return rows.map((row) => ({ id: row.id, objectKeys: row.keys }));
  }

  /** Of these messages those whose content may still go, asked right before their objects do. */
  async function selectStillPurgeableRemoved(
    db: Db,
    args: { removedBefore: Date; ids: readonly string[] },
  ): Promise<Set<string>> {
    // index: messages_pkey
    const rows = await db.execute<{ id: string }>(
      sql`select m.id from messages m
          where m.id = any(${idList(args.ids)}) and ${purgeable(args.removedBefore)}`,
      'objects',
    );
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * After the objects of removed messages are deleted: their text goes, and what they carried, but of
   * one that a report or a court has come to keep since they were read. Returns how many were cleared.
   */
  async function clearRemovedMessageContent(
    tx: Tx,
    args: { removedBefore: Date; ids: readonly string[] },
  ): Promise<number> {
    if (args.ids.length === 0) {
      return 0;
    }
    await lockConversationsOf(tx, args.ids);
    // index: messages_pkey
    const cleared = await tx.execute<{ id: string }>(
      sql`update messages m set body = null, media_key = null, media = null
          where m.id = any(${idList(args.ids)}) and ${purgeable(args.removedBefore)}
          returning m.id`,
      'objects',
    );
    // index: chat_attachments_message_id_key
    await tx.execute<never>(
      sql`delete from chat_attachments
          where message_id = any(${idList(cleared.map(({ id }) => id))})`,
    );
    return cleared.length;
  }

  /**
   * After the objects of refused photos are deleted: nothing names them any more, but of one that a
   * court has come to keep since they were read.
   */
  async function clearBlockedMessageMedia(tx: Tx, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    await lockConversationsOf(tx, ids);
    return countOf(
      tx,
      sql`update messages m set media_key = null, media = null
          where m.id = any(${idList(ids)}) and m.status = 'blocked' and ${noHold}
          returning 1`,
    );
  }

  /**
   * Drops the rows, with the name of a file, of refused attachments whose message was removed before
   * `removedBefore` and holds nothing any more, so that nothing else finds them. A court keeps one;
   * nobody but its sender saw it, so no report does.
   */
  async function clearRefusedAttachments(
    tx: Tx,
    args: { removedBefore: Date; limit: number },
  ): Promise<number> {
    const due = sql`a.state = 'blocked' and a.object_deleted_at is not null
      and m.deleted_at < ${instantParam(args.removedBefore)}
      and m.body is null and m.media_key is null
      and ${noHold}`;
    // Read once a night over what was refused. index: messages_pkey
    const rows = await tx.execute<{ id: string }>(
      sql`select m.id from chat_attachments a join messages m on m.id = a.message_id
          where ${due}
          limit ${args.limit}`,
      'objects',
    );
    const ids = rows.map(({ id }) => id);
    if (ids.length === 0) {
      return 0;
    }
    await lockConversationsOf(tx, ids);
    // index: chat_attachments_message_id_key, messages_pkey
    return countOf(
      tx,
      sql`delete from chat_attachments a using messages m
          where m.id = a.message_id and m.id = any(${idList(ids)}) and ${due}
          returning 1`,
    );
  }

  return {
    selectPurgeableRemovedMessages,
    selectStillPurgeableRemoved,
    clearRemovedMessageContent,
    clearBlockedMessageMedia,
    clearRefusedAttachments,
  };
}
