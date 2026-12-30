import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { LAST_PREVIEW_CODE_POINTS, PUSH_PREVIEW_CODE_POINTS } from '../../messages/constants.ts';
import { previewText } from '../../messages/content.ts';
import type { SharedType } from '../../schemas/messages.ts';
import { MessageMediaJsonSchema } from '../message-copies.ts';
import type { MessageMediaJson } from '../message-copies.ts';
import type { Db, Tx } from './database.ts';

// The text of direct messages and the preview of the newest one: beside this file nothing reads or
// writes them. Every statement is a parameterised template, and nothing here logs.

export type StoredMessageStatus = 'processing' | 'sent' | 'hidden' | 'blocked';

export type MessageRow = {
  id: string;
  conversationId: string;
  senderId: string;
  /** Null when the message has no text or is removed (masked in SQL). */
  body: string | null;
  mediaKey: string | null;
  media: MessageMediaJson | null;
  sharedType: SharedType | null;
  sharedId: string | null;
  status: StoredMessageStatus;
  deletedAt: Date | null;
  createdAt: Date;
};

// The driver hands timestamps back as Postgres text; that text goes back into SQL unchanged, so no
// microsecond is lost, and becomes a Date only on the way out.
type PgInstant = Date | string;

function instantParam(value: PgInstant | null): SQL {
  if (value === null) {
    return sql`${null}::timestamptz`;
  }
  return sql`${typeof value === 'string' ? value : value.toISOString()}::timestamptz`;
}

function toDate(value: PgInstant): Date {
  return value instanceof Date ? value : new Date(value);
}

function toDateOrNull(value: PgInstant | null): Date | null {
  return value === null ? null : toDate(value);
}

function idArray(ids: readonly string[]): SQL {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/** The stored preview of a sent text message with no photo and no shared item; null otherwise. */
function lastPreviewOf(message: {
  status: StoredMessageStatus;
  body: string | null;
  mediaKey: string | null;
  sharedType: string | null;
}): string | null {
  if (
    message.status !== 'sent' ||
    message.body === null ||
    message.mediaKey !== null ||
    message.sharedType !== null
  ) {
    return null;
  }
  return previewText(message.body, LAST_PREVIEW_CODE_POINTS, 'collapse');
}

/** The last_* move: one statement that never moves the columns back to an older message. */
async function moveLast(
  tx: Tx,
  args: {
    conversationId: string;
    messageId: string;
    senderId: string;
    createdAt: PgInstant;
    preview: string | null;
  },
): Promise<void> {
  await tx.execute(
    sql`update conversations
        set last_message_at = ${instantParam(args.createdAt)},
            last_message_id = ${args.messageId}::uuid,
            last_sender_id = ${args.senderId}::uuid,
            last_preview = ${args.preview}::text
        where id = ${args.conversationId}::uuid
          and (last_message_id is null or last_message_id < ${args.messageId}::uuid)`,
  );
}

/** Masked columns of `messages m`: a removed row returns no text, photo or shared item. */
const MASKED_COLUMNS = sql`m.id, m.conversation_id, m.sender_id,
  case when m.deleted_at is null then m.body end as body,
  case when m.deleted_at is null then m.media_key end as media_key,
  case when m.deleted_at is null then m.media end as media,
  case when m.deleted_at is null then m.shared_type end as shared_type,
  case when m.deleted_at is null then m.shared_id end as shared_id,
  m.status, m.deleted_at, m.created_at`;

type MaskedDbRow = {
  id: string;
  conversation_id: string;
  sender_id: string;
  body: string | null;
  media_key: string | null;
  media: MessageMediaJson | null;
  shared_type: SharedType | null;
  shared_id: string | null;
  status: StoredMessageStatus;
  deleted_at: PgInstant | null;
  created_at: PgInstant;
};

function messageRowOf(row: MaskedDbRow): MessageRow {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    body: row.body,
    mediaKey: row.media_key,
    media: row.media,
    sharedType: row.shared_type,
    sharedId: row.shared_id,
    status: row.status,
    deletedAt: toDateOrNull(row.deleted_at),
    createdAt: toDate(row.created_at),
  };
}

/** Inserts one message (on conflict (id) do nothing). For status sent or hidden also moves the conversation's last_* columns. */
export async function insertMessage(
  tx: Tx,
  input: {
    id: string;
    conversationId: string;
    senderId: string;
    body: string | null;
    uploadId: string | null;
    mediaKey: string | null;
    sharedType: MessageRow['sharedType'];
    sharedId: string | null;
    status: 'processing' | 'sent' | 'hidden';
  },
): Promise<{ inserted: boolean }> {
  if ((input.mediaKey !== null) !== (input.status === 'processing')) {
    throw new Error('message insert does not match its status');
  }
  const rows = await tx.execute<{ created_at: PgInstant }>(
    sql`insert into messages
          (id, conversation_id, sender_id, body, upload_id, media_key, shared_type, shared_id, status)
        values (${input.id}::uuid, ${input.conversationId}::uuid, ${input.senderId}::uuid,
          ${input.body}::text, ${input.uploadId}::uuid, ${input.mediaKey}::text,
          ${input.sharedType}::text, ${input.sharedId}::uuid, ${input.status})
        on conflict (id) do nothing
        returning created_at`,
    'objects',
  );
  const inserted = rows[0];
  if (inserted === undefined) {
    return { inserted: false };
  }
  if (input.status === 'sent' || input.status === 'hidden') {
    await moveLast(tx, {
      conversationId: input.conversationId,
      messageId: input.id,
      senderId: input.senderId,
      createdAt: inserted.created_at,
      preview: lastPreviewOf(input),
    });
  }
  return { inserted: true };
}

/** Worker: a processing photo becomes sent; stores media, null for a message whose attachment row holds it; moves last_* when newer. False when the row is not processing or is removed. */
export async function markMessageDelivered(
  tx: Tx,
  messageId: string,
  media: MessageMediaJson | null,
): Promise<{ delivered: boolean }> {
  const stored = media === null ? null : JSON.stringify(MessageMediaJsonSchema.parse(media));
  const rows = await tx.execute<{
    conversation_id: string;
    sender_id: string;
    created_at: PgInstant;
  }>(
    sql`update messages set status = 'sent', media = ${stored}::jsonb
        where id = ${messageId}::uuid and status = 'processing' and deleted_at is null
        returning conversation_id, sender_id, created_at`,
    'objects',
  );
  const row = rows[0];
  if (row === undefined) {
    return { delivered: false };
  }
  await moveLast(tx, {
    conversationId: row.conversation_id,
    messageId,
    senderId: row.sender_id,
    createdAt: row.created_at,
    preview: null,
  });
  return { delivered: true };
}

/** Worker: a processing photo is refused. Media stays null. */
export async function markMessageBlocked(tx: Tx, messageId: string): Promise<{ changed: boolean }> {
  const rows = await tx.execute<{ one: number }>(
    sql`update messages set status = 'blocked'
        where id = ${messageId}::uuid and status = 'processing'
        returning 1 as one`,
    'objects',
  );
  return { changed: rows.length > 0 };
}

/**
 * The author or the platform removes it: sets deleted_at, to `at` when it was removed before; clears
 * last_preview when it is the conversation's last message.
 */
export async function removeMessage(
  tx: Tx,
  messageId: string,
  at?: Date,
): Promise<{ changed: boolean }> {
  const removedAt = at === undefined ? sql`now()` : sql`${at.toISOString()}::timestamptz`;
  const rows = await tx.execute<{ conversation_id: string }>(
    sql`update messages set deleted_at = ${removedAt}
        where id = ${messageId}::uuid and deleted_at is null
        returning conversation_id`,
    'objects',
  );
  const row = rows[0];
  if (row === undefined) {
    return { changed: false };
  }
  await tx.execute(
    sql`update conversations set last_preview = null
        where id = ${row.conversation_id}::uuid and last_message_id = ${messageId}::uuid`,
  );
  return { changed: true };
}

/** The admin restore: clears deleted_at while body or media is still stored; recomputes last_preview when it is the conversation's last message. False when the content was already purged. */
export async function restoreMessage(tx: Tx, messageId: string): Promise<{ changed: boolean }> {
  const rows = await tx.execute<{
    conversation_id: string;
    status: StoredMessageStatus;
    body: string | null;
    media_key: string | null;
    shared_type: string | null;
  }>(
    sql`update messages set deleted_at = null
        where id = ${messageId}::uuid and deleted_at is not null
          and (body is not null or media_key is not null or media is not null)
        returning conversation_id, status, body, media_key, shared_type`,
    'objects',
  );
  const row = rows[0];
  if (row === undefined) {
    return { changed: false };
  }
  const preview = lastPreviewOf({
    status: row.status,
    body: row.body,
    mediaKey: row.media_key,
    sharedType: row.shared_type,
  });
  await tx.execute(
    sql`update conversations set last_preview = ${preview}::text
        where id = ${row.conversation_id}::uuid and last_message_id = ${messageId}::uuid`,
  );
  return { changed: true };
}

/** One page of the viewer's visible messages, newest first; bodies of removed rows are null. */
export async function selectThreadPage(
  db: Db,
  args: {
    conversationId: string;
    viewerId: string;
    clearedAt: Date | null;
    beforeId: string | null;
    limit: number;
  },
): Promise<MessageRow[]> {
  // index: messages_thread
  const rows = await db.execute<MaskedDbRow>(
    sql`select ${MASKED_COLUMNS}
        from messages m
        where m.conversation_id = ${args.conversationId}::uuid
          and m.created_at > coalesce(${instantParam(args.clearedAt)}, '-infinity'::timestamptz)
          and (m.status in ('sent', 'hidden')
               or (m.sender_id = ${args.viewerId}::uuid and m.status in ('processing', 'blocked')))
          and (${args.beforeId}::uuid is null or m.id < ${args.beforeId}::uuid)
        order by m.id desc
        limit ${args.limit}`,
    'objects',
  );
  return rows.map(messageRowOf);
}

/** Rows by id, with the same masking; used to build responses after a send. */
export async function selectMessagesByIds(db: Db, ids: readonly string[]): Promise<MessageRow[]> {
  if (ids.length === 0) {
    return [];
  }
  // index: messages_pkey
  const rows = await db.execute<MaskedDbRow>(
    sql`select ${MASKED_COLUMNS}
        from messages m
        where m.id = any(${idArray(ids)})
        order by m.id desc`,
    'objects',
  );
  return rows.map(messageRowOf);
}

/** The preview of the newest message, by the conversation's id. */
export async function selectLastPreviews(
  db: Db,
  conversationIds: readonly string[],
): Promise<Map<string, string | null>> {
  const previews = new Map<string, string | null>();
  if (conversationIds.length === 0) {
    return previews;
  }
  // index: conversations_pkey
  const rows = await db.execute<{ id: string; last_preview: string | null }>(
    sql`select id, last_preview from conversations where id = any(${idArray(conversationIds)})`,
    'objects',
  );
  for (const row of rows) {
    previews.set(row.id, row.last_preview);
  }
  return previews;
}

/** The push text of a delivered, unremoved message, or null when it may not be shown. */
export async function selectPushPreview(
  db: Db,
  messageId: string,
): Promise<{ text: string | null } | null> {
  const rows = await db.execute<{
    status: StoredMessageStatus;
    deleted_at: PgInstant | null;
    body: string | null;
  }>(sql`select status, deleted_at, body from messages where id = ${messageId}::uuid`, 'objects');
  const row = rows[0];
  if (row === undefined || row.status !== 'sent' || row.deleted_at !== null) {
    return null;
  }
  return {
    text: row.body === null ? null : previewText(row.body, PUSH_PREVIEW_CODE_POINTS, 'each'),
  };
}
