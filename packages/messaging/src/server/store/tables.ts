import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { BuildAliasTable } from 'drizzle-orm/pg-core';
import type { MessageMediaJson } from '../message-copies.ts';

// The tables the store reads and writes, as it relies on them: their columns, and the keys that settle
// which of two writers was first. The application makes them, in migrations of its own, with more rules
// and indexes than these; databaseProblems compares a database with what is written here.

/** Of the application's own table of accounts, the only three columns the store reads. */
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  status: text('status').notNull(),
  dmPolicy: text('dm_policy').notNull(),
});

/**
 * Of the application's own table of uploads what the store reads: whose it is, what it was made for,
 * and whether its object is still there. An upload that goes leaves the attachment without one.
 */
export const uploads = pgTable('uploads', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  key: text('key').notNull(),
  kind: text('kind').notNull(),
  purpose: text('purpose').notNull(),
  platform: text('platform').notNull(),
  contentType: text('content_type').notNull(),
  maxBytes: bigint('max_bytes', { mode: 'number' }).notNull(),
  objectDeletedAt: timestamp('object_deleted_at', { withTimezone: true, mode: 'date' }),
});

export type UsersTable = typeof users | BuildAliasTable<typeof users, string>;

/** A discussion or a group. `last_*` describe the newest message that is sent and not removed. */
export const rooms = pgTable(
  'rooms',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind').notNull(),
    subjectKind: text('subject_kind'),
    subjectId: uuid('subject_id'),
    name: text('name'),
    state: text('state').notNull().default('open'),
    slowModeSeconds: integer('slow_mode_seconds').notNull().default(0),
    headPosition: bigint('head_position', { mode: 'number' }).notNull().default(0),
    revision: bigint('revision', { mode: 'number' }).notNull().default(0),
    resetRevision: bigint('reset_revision', { mode: 'number' }).notNull().default(0),
    lastMessageId: uuid('last_message_id'),
    lastPosition: bigint('last_position', { mode: 'number' }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true, mode: 'date' }),
    lastSenderId: uuid('last_sender_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('rooms_subject')
      .on(table.subjectKind, table.subjectId)
      .where(sql`${table.subjectId} is not null`),
  ],
);

/**
 * How many a room holds and how many are in it, apart from `rooms`, so that a rush of joins never waits
 * for a message. Every change of a membership holds this row.
 */
export const roomSeats = pgTable('room_seats', {
  roomId: uuid('room_id').primaryKey(),
  memberLimit: integer('member_limit').notNull(),
  activeCount: integer('active_count').notNull().default(0),
});

/** Who is, or was, in a room. `epoch` counts the entries of one person. */
export const roomMembers = pgTable(
  'room_members',
  {
    roomId: uuid('room_id').notNull(),
    userId: uuid('user_id').notNull(),
    ref: uuid('ref')
      .notNull()
      .default(sql`gen_random_uuid()`),
    role: text('role').notNull().default('member'),
    roleSince: timestamp('role_since', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    status: text('status').notNull().default('active'),
    epoch: integer('epoch').notNull().default(1),
    entry: text('entry').notNull(),
    viaSubjectId: uuid('via_subject_id'),
    joinedAt: timestamp('joined_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    historyFloor: bigint('history_floor', { mode: 'number' }).notNull().default(0),
    lastReadPosition: bigint('last_read_position', { mode: 'number' }).notNull().default(0),
    muted: boolean('muted').notNull().default(false),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true, mode: 'date' }),
    lastVisibleAt: timestamp('last_visible_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    primaryKey({ name: 'room_members_pkey', columns: [table.roomId, table.userId] }),
    unique('room_members_ref_key').on(table.ref),
    uniqueIndex('room_members_owner')
      .on(table.roomId)
      .where(sql`${table.role} = 'owner' and ${table.status} = 'active'`),
  ],
);

/** What the platform decided about one person in one room: lifted, never edited. */
export const roomSanctions = pgTable(
  'room_sanctions',
  {
    id: uuid('id').primaryKey(),
    roomId: uuid('room_id').notNull(),
    userId: uuid('user_id').notNull(),
    kind: text('kind').notNull(),
    until: timestamp('until', { withTimezone: true, mode: 'date' }),
    reason: text('reason').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    liftedAt: timestamp('lifted_at', { withTimezone: true, mode: 'date' }),
    liftedBy: uuid('lifted_by'),
  },
  (table) => [
    uniqueIndex('room_sanctions_one')
      .on(table.roomId, table.userId, table.kind)
      .where(sql`${table.liftedAt} is null`),
  ],
);

/** An invitation into a group. `group_name` is the name when it was sent. */
export const roomInvitations = pgTable(
  'room_invitations',
  {
    id: uuid('id').primaryKey(),
    roomId: uuid('room_id').notNull(),
    inviterId: uuid('inviter_id').notNull(),
    inviteeId: uuid('invitee_id').notNull(),
    groupName: text('group_name').notNull(),
    status: text('status').notNull().default('pending'),
    silent: boolean('silent').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (table) => [
    uniqueIndex('room_invitations_pending')
      .on(table.roomId, table.inviteeId)
      .where(sql`${table.status} = 'pending'`),
  ],
);

/** A person who is still to be added to a discussion. Only waiting rows exist. */
export const roomJoinIntents = pgTable(
  'room_join_intents',
  {
    userId: uuid('user_id').notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: uuid('subject_id').notNull(),
    source: text('source').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAt: timestamp('next_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'room_join_intents_pkey',
      columns: [table.userId, table.subjectKind, table.subjectId],
    }),
  ],
);

/**
 * A message of a room. `position` numbers what the room shows and is null while a file is checked or
 * refused; `revision` is the one of the room when this row last changed.
 */
export const roomMessages = pgTable(
  'room_messages',
  {
    id: uuid('id').primaryKey(),
    roomId: uuid('room_id').notNull(),
    position: bigint('position', { mode: 'number' }),
    revision: bigint('revision', { mode: 'number' }).notNull(),
    sentRevision: bigint('sent_revision', { mode: 'number' }),
    senderId: uuid('sender_id'),
    sendKey: uuid('send_key').notNull(),
    body: text('body'),
    replyToId: uuid('reply_to_id'),
    sharedType: text('shared_type'),
    sharedId: uuid('shared_id'),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    postedAt: timestamp('posted_at', { withTimezone: true, mode: 'date' }),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    removedBy: text('removed_by'),
    purgedAt: timestamp('purged_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    uniqueIndex('room_messages_send').on(table.roomId, table.senderId, table.sendKey),
    uniqueIndex('room_messages_position').on(table.roomId, table.position),
  ],
);

/** The conversation of two people, `user_a` the smaller id. `last_*` describe the newest message. */
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey(),
    userA: uuid('user_a').notNull(),
    userB: uuid('user_b').notNull(),
    status: text('status').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    declinedAt: timestamp('declined_at', { withTimezone: true, mode: 'date' }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true, mode: 'date' }),
    lastMessageId: uuid('last_message_id'),
    lastSenderId: uuid('last_sender_id'),
    lastPreview: text('last_preview'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [unique('conversations_pair_key').on(table.userA, table.userB)],
);

export type ConversationsTable =
  typeof conversations | BuildAliasTable<typeof conversations, string>;

/** Each member's read marker, mute, and the time up to which they deleted the conversation. */
export const conversationMembers = pgTable(
  'conversation_members',
  {
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id').notNull(),
    lastReadId: uuid('last_read_id'),
    muted: boolean('muted').notNull().default(false),
    clearedAt: timestamp('cleared_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'conversation_members_pkey',
      columns: [table.conversationId, table.userId],
    }),
  ],
);

/** A message between two people: text, one photo, video or file, or a shared record. */
export const messages = pgTable('messages', {
  id: uuid('id').primaryKey(),
  conversationId: uuid('conversation_id').notNull(),
  senderId: uuid('sender_id').notNull(),
  body: text('body'),
  uploadId: uuid('upload_id'),
  mediaKey: text('media_key'),
  media: jsonb('media').$type<MessageMediaJson>(),
  sharedType: text('shared_type'),
  sharedId: uuid('shared_id'),
  status: text('status').notNull().default('sent'),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

/** The one photo, video or file of a message, in a room or between two people. */
export const chatAttachments = pgTable(
  'chat_attachments',
  {
    id: uuid('id').primaryKey(),
    roomMessageId: uuid('room_message_id'),
    messageId: uuid('message_id'),
    uploadId: uuid('upload_id'),
    kind: text('kind').notNull(),
    state: text('state').notNull().default('processing'),
    objectKey: text('object_key').notNull(),
    thumbKey: text('thumb_key'),
    posterKey: text('poster_key'),
    name: text('name'),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    blurhash: text('blurhash'),
    sha256: text('sha256'),
    dhash: bigint('dhash', { mode: 'bigint' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    objectDeletedAt: timestamp('object_deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    unique('chat_attachments_room_message_id_key').on(table.roomMessageId),
    unique('chat_attachments_message_id_key').on(table.messageId),
    unique('chat_attachments_upload_id_key').on(table.uploadId),
  ],
);

export type RoomMessagesTable = typeof roomMessages | BuildAliasTable<typeof roomMessages, string>;

/** The tables that are the application's own: the store only reads them. */
export const READ_TABLES = [users, uploads] as const;

/** Every table a statement of the store names. */
export const STORE_TABLES = [
  ...READ_TABLES,
  rooms,
  roomSeats,
  roomMembers,
  roomSanctions,
  roomInvitations,
  roomJoinIntents,
  roomMessages,
  conversations,
  conversationMembers,
  messages,
  chatAttachments,
] as const;
