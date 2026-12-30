import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  CONVERSATION_REPORT_CONTEXT,
  REPORT_CONTEXT_AFTER,
  REPORT_CONTEXT_BEFORE,
} from '../../messages/constants.ts';
import type { SharedType } from '../../schemas/messages.ts';
import { ReportContextSchema } from '../message-copies.ts';
import type { MessageMediaJson, ReportContext } from '../message-copies.ts';
import { RoomReportContextSchema } from '../room-copies.ts';
import type { RoomReportContext } from '../room-copies.ts';
import type { Db, Tx } from './database.ts';
import type { StoredMessageStatus } from './direct-text.ts';
import { instantParam, toDate, toDateOrNull } from './params.ts';
import type { PgInstant } from './params.ts';
import { isoInstant } from './sql.ts';

// Every way in which what people wrote leaves the chats for somebody who was not written to: into a
// report, before an admin who looks at a held message, under a legal hold, and into the file with a
// person's own data. Each gives what that one needs and no more. Nothing here logs.

type ContextRow = {
  id: string;
  position: string;
  senderId: string | null;
  body: string | null;
  sharedType: 'office' | 'person' | null;
  sharedId: string | null;
  status: 'sent' | 'held';
  removedBy: 'author' | 'group_admin' | 'platform' | null;
  createdAt: string;
  attachment: RoomReportContext['messages'][number]['attachment'];
};

// index: room_messages_position, chat_attachments_room_message_id_key
const CONTEXT_ROWS = sql`select m.id, m.position, m.sender_id as "senderId", m.body,
         m.shared_type as "sharedType", m.shared_id as "sharedId", m.status,
         m.removed_by as "removedBy", ${isoInstant(sql`m.created_at`)} as "createdAt",
         case when a.id is not null then jsonb_build_object('kind', a.kind, 'name', a.name,
           'object_key', a.object_key, 'thumb_key', a.thumb_key, 'poster_key', a.poster_key)
         end as attachment
       from room_messages m
       left join chat_attachments a
         on a.room_message_id = m.id and a.state = 'ready' and a.object_deleted_at is null`;

/**
 * The copy for a report: the messages around the reported one, or the newest of the room when the
 * report is on the room. The caller holds the row of the room and stores the copy in this transaction,
 * so nothing is cleared meanwhile. Only what others could read at some time from `floor` on is copied;
 * one its author took back is, until its text is gone.
 */
export async function copyRoomForReport(
  tx: Tx,
  input: { roomId: string; floor: number; anchor: { position: number } | null },
): Promise<RoomReportContext> {
  const { roomId, floor, anchor } = input;
  const read = (which: SQL, limit: number): Promise<ContextRow[]> =>
    tx.execute<ContextRow>(
      sql`${CONTEXT_ROWS}
          where m.room_id = ${roomId}::uuid and m.position > ${floor}
            and m.sent_revision is not null and m.purged_at is null and ${which}
          limit ${limit}`,
      'objects',
    );
  const before = await read(
    anchor === null
      ? sql`true order by m.position desc`
      : sql`m.position <= ${anchor.position} order by m.position desc`,
    anchor === null ? CONVERSATION_REPORT_CONTEXT : REPORT_CONTEXT_BEFORE + 1,
  );
  const after =
    anchor === null
      ? []
      : await read(
          sql`m.position > ${anchor.position} order by m.position asc`,
          REPORT_CONTEXT_AFTER,
        );
  const reported = anchor === null ? null : before[0];
  if (reported !== null && Number(reported?.position) !== anchor?.position) {
    throw new Error('The reported message cannot be copied.');
  }
  return RoomReportContextSchema.parse({
    room_id: roomId,
    messages: [...before.reverse(), ...after].map((row) => ({
      id: row.id,
      position: Number(row.position),
      sender_id: row.senderId,
      body: row.body,
      shared: row.sharedId === null ? null : { type: row.sharedType, id: row.sharedId },
      attachment: row.attachment,
      status: row.status,
      removed_by: row.removedBy,
      created_at: row.createdAt,
    })),
    reported_message_id: reported?.id ?? null,
  });
}

/** A message that waits for somebody to look at it. */
export type HeldRoomMessage = {
  id: string;
  roomId: string;
  roomKind: 'discussion' | 'group';
  /** The record of a discussion; null for a group. */
  subject: { kind: 'office' | 'person'; id: string } | null;
  position: number;
  senderId: string | null;
  body: string | null;
  shared: { type: 'office' | 'person'; id: string } | null;
  attachment: RoomReportContext['messages'][number]['attachment'];
  createdAt: string;
  /** False for one that nobody but its author ever saw. */
  wasShown: boolean;
};

type HeldRow = Omit<HeldRoomMessage, 'position' | 'subject' | 'shared'> & {
  position: string;
  subjectKind: 'office' | 'person' | null;
  subjectId: string | null;
  sharedType: 'office' | 'person' | null;
  sharedId: string | null;
};

/** The held messages after one id, the oldest first. Why each is held the application knows. */
export async function selectHeldRoomMessages(
  db: Db | Tx,
  input: { roomId: string | null; after: string | null; limit: number },
): Promise<HeldRoomMessage[]> {
  const { roomId, after, limit } = input;
  // index: room_messages_held, rooms_pkey, chat_attachments_room_message_id_key
  const rows = await db.execute<HeldRow>(
    sql`select m.id, m.room_id as "roomId", r.kind as "roomKind", r.subject_kind as "subjectKind",
               r.subject_id as "subjectId", m.position, m.sender_id as "senderId", m.body,
               m.shared_type as "sharedType", m.shared_id as "sharedId",
               ${isoInstant(sql`m.created_at`)} as "createdAt",
               m.sent_revision is not null as "wasShown",
               case when a.id is not null then jsonb_build_object('kind', a.kind, 'name', a.name,
                 'object_key', a.object_key, 'thumb_key', a.thumb_key, 'poster_key', a.poster_key)
               end as attachment
        from room_messages m
        join rooms r on r.id = m.room_id
        left join chat_attachments a
          on a.room_message_id = m.id and a.state = 'ready' and a.object_deleted_at is null
        where m.status = 'held' and m.deleted_at is null
          and (${roomId}::uuid is null or m.room_id = ${roomId}::uuid)
          and (${after}::uuid is null or m.id > ${after}::uuid)
        order by m.id limit ${limit}`,
    'objects',
  );
  return rows.map(({ subjectKind, subjectId, sharedType, sharedId, position, ...row }) => ({
    ...row,
    position: Number(position),
    subject:
      subjectKind === null || subjectId === null ? null : { kind: subjectKind, id: subjectId },
    shared: sharedType === null || sharedId === null ? null : { type: sharedType, id: sharedId },
  }));
}

/** What a held message carries, as stored: its objects, its original and the name of a file. */
export async function readHeldAttachment(
  tx: Tx,
  of: { roomMessageId: string } | { messageId: string },
): Promise<{ keys: string[]; uploadId: string | null; name: string | null } | null> {
  const wanted =
    'roomMessageId' in of
      ? sql`room_message_id = ${of.roomMessageId}::uuid`
      : sql`message_id = ${of.messageId}::uuid`;
  // index: chat_attachments_room_message_id_key, chat_attachments_message_id_key
  const [row] = await tx.execute<{ keys: string[]; uploadId: string | null; name: string | null }>(
    sql`select array_remove(array[object_key, thumb_key, poster_key], null) as keys,
               upload_id as "uploadId", name
        from chat_attachments where ${wanted}`,
    'objects',
  );
  return row ?? null;
}

/**
 * A message of a room for a legal hold: its stored text whatever became of it, before it is removed.
 * The account that wrote it is locked first and then the room, as when somebody writes or reports.
 */
export async function readRoomMessageForLegalHold(
  tx: Tx,
  messageId: string,
): Promise<{ roomId: string; senderId: string | null; body: string | null } | null> {
  // index: room_messages_pkey, users_pkey
  await tx.execute<never>(
    sql`select 1 from users
        where id = (select sender_id from room_messages where id = ${messageId}::uuid)
        for no key update`,
  );
  // index: room_messages_pkey, rooms_pkey
  await tx.execute<never>(
    sql`select 1 from rooms
        where id = (select room_id from room_messages where id = ${messageId}::uuid)
        for no key update`,
  );
  const [row] = await tx.execute<{ roomId: string; senderId: string | null; body: string | null }>(
    sql`select room_id as "roomId", sender_id as "senderId", body from room_messages
        where id = ${messageId}::uuid for update`,
    'objects',
  );
  return row ?? null;
}

/** The same of a message between two people, with its photo and the other one of the two. */
export async function readMessageForLegalHold(
  tx: Tx,
  messageId: string,
): Promise<{
  id: string;
  conversationId: string;
  senderId: string;
  otherId: string;
  body: string | null;
  status: StoredMessageStatus;
  deletedAt: Date | null;
  mediaKey: string | null;
  media: MessageMediaJson | null;
  uploadId: string | null;
} | null> {
  // The row is locked: the hold removes the message and then keeps this text.
  // index: messages_pkey, conversations_pkey
  const rows = await tx.execute<{
    id: string;
    conversation_id: string;
    sender_id: string;
    body: string | null;
    status: StoredMessageStatus;
    deleted_at: PgInstant | null;
    media_key: string | null;
    media: MessageMediaJson | null;
    upload_id: string | null;
    other_id: string;
  }>(
    sql`select m.id, m.conversation_id, m.sender_id, m.body, m.status, m.deleted_at, m.media_key,
          m.media, m.upload_id,
          case when c.user_a = m.sender_id then c.user_b else c.user_a end as other_id
        from messages m
        join conversations c on c.id = m.conversation_id
        where m.id = ${messageId}::uuid
        for update of m`,
    'objects',
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    otherId: row.other_id,
    body: row.body,
    status: row.status,
    deletedAt: toDateOrNull(row.deleted_at),
    mediaKey: row.media_key,
    media: row.media,
    uploadId: row.upload_id,
  };
}

type ContextDbRow = {
  id: string;
  sender_id: string;
  body: string | null;
  media_key: string | null;
  status: 'sent' | 'hidden';
  deleted_at: PgInstant | null;
  created_at: PgInstant;
};

/** What a report names went while the report waited for it. */
export class ReportTargetGoneError extends Error {
  override readonly name = 'ReportTargetGoneError';
}

/**
 * The copy for a report on a message between two people, or on their conversation. The anchor must be a
 * sent or hidden message from after the reporter cleared the chat; otherwise it throws.
 * It holds the row of the conversation, and the caller stores the copy in this transaction, so that
 * whoever clears a text meanwhile waits and then finds the report.
 */
export async function copyConversationForReport(
  tx: Tx,
  args: {
    reporterId: string;
    conversationId: string;
    anchorMessageId: string;
    kind: 'message' | 'conversation';
  },
): Promise<ReportContext> {
  // Until the report is stored nothing it needs is cleared. index: conversations_pkey
  await tx.execute<never>(
    sql`select 1 from conversations where id = ${args.conversationId}::uuid for no key update`,
  );
  const members = await tx.execute<{ cleared_at: PgInstant | null }>(
    sql`select cleared_at from conversation_members
        where conversation_id = ${args.conversationId}::uuid and user_id = ${args.reporterId}::uuid`,
    'objects',
  );
  const member = members[0];
  if (member === undefined) {
    throw new ReportTargetGoneError('reporter is not a member');
  }
  // A removed message is copied with its text as long as that is stored.
  const eligible = sql`m.conversation_id = ${args.conversationId}::uuid
    and m.created_at > coalesce(${instantParam(member.cleared_at)}, '-infinity'::timestamptz)
    and m.status in ('sent', 'hidden')`;
  const columns = sql`m.id, m.sender_id, m.body, m.media_key, m.status, m.deleted_at, m.created_at`;

  // index: messages_thread
  const anchors = await tx.execute<ContextDbRow>(
    sql`select ${columns} from messages m where ${eligible} and m.id = ${args.anchorMessageId}::uuid`,
    'objects',
  );
  const anchor = anchors[0];
  if (anchor === undefined) {
    throw new ReportTargetGoneError('report anchor is not eligible');
  }
  const beforeLimit = args.kind === 'message' ? REPORT_CONTEXT_BEFORE : CONVERSATION_REPORT_CONTEXT;
  // index: messages_thread
  const before = await tx.execute<ContextDbRow>(
    sql`select ${columns} from messages m
        where ${eligible} and m.id < ${args.anchorMessageId}::uuid
        order by m.id desc
        limit ${beforeLimit}`,
    'objects',
  );
  let after: ContextDbRow[] = [];
  if (args.kind === 'message') {
    // index: messages_thread
    after = await tx.execute<ContextDbRow>(
      sql`select ${columns} from messages m
          where ${eligible} and m.id > ${args.anchorMessageId}::uuid
          order by m.id asc
          limit ${REPORT_CONTEXT_AFTER}`,
      'objects',
    );
  }
  const ordered = [...before.reverse(), anchor, ...after];
  return ReportContextSchema.parse({
    messages: ordered.map((row) => ({
      id: row.id,
      sender_id: row.sender_id,
      body: row.body,
      media_key: row.media_key,
      status: row.status,
      deleted_at: row.deleted_at === null ? null : toDate(row.deleted_at).toISOString(),
      created_at: toDate(row.created_at).toISOString(),
    })),
    reported_message_id: args.anchorMessageId,
  });
}

/** One message of a person's own, for the file with their data. */
export type OwnRoomMessage = {
  id: string;
  roomId: string;
  body: string | null;
  shared: { type: 'office' | 'person'; id: string } | null;
  /** The name of a file, as they sent it. */
  attachment: { kind: 'photo' | 'video' | 'file'; name: string | null } | null;
  reply: boolean;
  at: string;
};

/**
 * One page of what a person wrote in rooms and has not taken back, by room and time, whether they are
 * still in the room or not. Of the message they answered only that there was one.
 */
export async function selectRoomMessagesWritten(
  db: Db,
  input: { userId: string; after: { roomId: string; id: string } | null; limit: number },
): Promise<OwnRoomMessage[]> {
  const { after } = input;
  // index: room_messages_sender, chat_attachments_room_message_id_key
  const rows = await db.execute<
    Omit<OwnRoomMessage, 'shared' | 'attachment'> & {
      kind: 'photo' | 'video' | 'file' | null;
      name: string | null;
      sharedType: 'office' | 'person' | null;
      sharedId: string | null;
    }
  >(
    sql`select m.id, m.room_id as "roomId", m.body, m.shared_type as "sharedType",
               m.shared_id as "sharedId", a.kind, a.name, m.reply_to_id is not null as reply,
               ${isoInstant(sql`coalesce(m.posted_at, m.created_at)`)} as at
        from room_messages m left join chat_attachments a on a.room_message_id = m.id
        where m.sender_id = ${input.userId}::uuid and m.deleted_at is null
          and ${after === null ? sql`true` : sql`(m.room_id, m.id) > (${after.roomId}::uuid, ${after.id}::uuid)`}
        order by m.room_id, m.id limit ${input.limit}`,
    'objects',
  );
  return rows.map(({ sharedType, sharedId, kind, name, ...row }) => ({
    ...row,
    attachment: kind === null ? null : { kind, name },
    shared: sharedType === null || sharedId === null ? null : { type: sharedType, id: sharedId },
  }));
}

/** How many rows one page of `readInPages` holds. */
const READ_PAGE_ROWS = 500;

/**
 * Runs one query and hands its rows over a page at a time, in the query's order, so that a long
 * answer is never held whole. All pages are of the one moment the query began, and the server runs
 * it once. `onPage` gets the read-only transaction the rows come from: what it reads through it is
 * current, and it needs no second connection. A query with no rows calls it never. What `onPage`
 * throws ends the read. The row type is the query's.
 */
async function readInPages<T extends Record<string, unknown>>(
  db: Db,
  query: SQL<T>,
  onPage: (rows: T[], tx: Tx) => Promise<void>,
): Promise<void> {
  await db.transaction(
    async (tx) => {
      await tx.execute(sql`declare read_in_pages no scroll cursor for ${query}`);
      for (;;) {
        const rows = await tx.execute<T>(
          sql.raw(`fetch forward ${String(READ_PAGE_ROWS)} from read_in_pages`),
          'objects',
        );
        if (rows.length > 0) {
          await onPage(rows, tx);
        }
        if (rows.length < READ_PAGE_ROWS) {
          return;
        }
      }
    },
    { accessMode: 'read only' },
  );
}

/** One message of an export, with the conversation it is in. */
export type ExportMessage = {
  conversationId: string;
  otherId: string;
  id: string;
  fromUser: boolean;
  body: string | null;
  hasPhoto: boolean;
  /** A video or a file; the name of a file only where this person sent it. */
  attachment: { kind: 'video' | 'file'; name: string | null } | null;
  sharedType: SharedType | null;
  sharedId: string | null;
  createdAt: string;
};

/**
 * For the file with their data: every message the user can still see, a page at a time, those of one
 * conversation after another; a conversation with an account being deleted is left out.
 */
export async function selectExportMessages(
  db: Db,
  userId: string,
  onPage: (messages: ExportMessage[], tx: Tx) => Promise<void>,
): Promise<void> {
  // index: conversation_members_user, messages_thread, chat_attachments_message_id_key
  await readInPages<{
    conversation_id: string;
    other_id: string;
    id: string;
    from_user: boolean;
    body: string | null;
    has_photo: boolean;
    attachment_kind: 'video' | 'file' | null;
    attachment_name: string | null;
    shared_type: SharedType | null;
    shared_id: string | null;
    created_at: PgInstant;
  }>(
    db,
    sql`select cm.conversation_id, ou.id as other_id, m.id,
          m.sender_id = ${userId}::uuid as from_user,
          case when m.deleted_at is null then m.body end as body,
          m.media_key is not null and a.id is null as has_photo, a.kind as attachment_kind,
          case when m.sender_id = ${userId}::uuid then a.name end as attachment_name,
          m.shared_type, m.shared_id, m.created_at
        from conversation_members cm
        join conversations c on c.id = cm.conversation_id
        join users ou on ou.id = case when c.user_a = ${userId}::uuid then c.user_b else c.user_a end
        join messages m on m.conversation_id = cm.conversation_id
        left join chat_attachments a on a.message_id = m.id
        where cm.user_id = ${userId}::uuid
          and ou.status <> 'deleting'
          and m.deleted_at is null
          and m.created_at > coalesce(cm.cleared_at, '-infinity'::timestamptz)
          and (m.status in ('sent', 'hidden')
               or (m.sender_id = ${userId}::uuid and m.status in ('processing', 'blocked')))
        order by cm.conversation_id, m.id`,
    async (rows, tx) => {
      await onPage(
        rows.map((row) => ({
          conversationId: row.conversation_id,
          otherId: row.other_id,
          id: row.id,
          fromUser: row.from_user,
          body: row.body,
          hasPhoto: row.has_photo,
          attachment:
            row.attachment_kind === null
              ? null
              : { kind: row.attachment_kind, name: row.attachment_name },
          sharedType: row.shared_type,
          sharedId: row.shared_id,
          createdAt: toDate(row.created_at).toISOString(),
        })),
        tx,
      );
    },
  );
}
