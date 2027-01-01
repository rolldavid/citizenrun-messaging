import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  bytea,
  customType,
  date,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// The tables of protected chats, as the statements here rely on them. The application makes them, in
// migrations of its own; `requireDatabase(db, PROTECTED_STORE_TABLES)` compares.

const time = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const places = customType<{ data: string }>({ dataType: () => 'int8multirange' });
const byteaList = customType<{ data: Uint8Array[] }>({ dataType: () => 'bytea[]' });

/** A device of an account. The recovery key stands on the list alone: it is in no chat. */
export const chatDevices = pgTable(
  'chat_devices',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull(),
    deviceClass: text('device_class').notNull(),
    signatureKey: bytea('signature_key').notNull(),
    status: text('status').notNull().default('active'),
    sessionId: uuid('session_id'),
    lastSeenOn: date('last_seen_on', { mode: 'string' }),
    createdAt: time('created_at').notNull().defaultNow(),
    removedAt: time('removed_at'),
  },
  (table) => [
    uniqueIndex('chat_devices_session')
      .on(table.sessionId)
      .where(sql`${table.sessionId} is not null`),
  ],
);

/** The first entry of a list names an identity; one of an account is current. */
export const chatIdentities = pgTable(
  'chat_identities',
  {
    accountId: uuid('account_id').notNull(),
    identity: bytea('identity').notNull(),
    state: text('state').notNull().default('current'),
    createdAt: time('created_at').notNull().defaultNow(),
    listNumber: integer('list_number').notNull(),
    listHash: bytea('list_hash').notNull(),
    /** What the next entry is checked against. It goes to nobody. */
    listState: bytea('list_state'),
    /** For the account alone. */
    hasRecoveryKey: boolean('has_recovery_key').notNull().default(false),
    /** The newest device that came back with a passkey, and when: for a while it alone changes the list. */
    returnedId: uuid('returned_id'),
    returnedAt: time('returned_at'),
  },
  (table) => [
    primaryKey({ name: 'chat_identities_pkey', columns: [table.accountId, table.identity] }),
    uniqueIndex('chat_identities_current')
      .on(table.accountId)
      .where(sql`${table.state} = 'current'`),
  ],
);

/** The signed entries, which are only ever added. */
export const chatDeviceLists = pgTable(
  'chat_device_lists',
  {
    accountId: uuid('account_id').notNull(),
    identity: bytea('identity').notNull(),
    number: integer('number').notNull(),
    hash: bytea('hash').notNull(),
    entry: bytea('entry').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'chat_device_lists_pkey',
      columns: [table.accountId, table.identity, table.number],
    }),
  ],
);

/** A package goes with its use; the last resort one stays, and `claimed_at` says that it was used. */
export const chatKeyPackages = pgTable(
  'chat_key_packages',
  {
    id: uuid('id').primaryKey(),
    deviceId: uuid('device_id').notNull(),
    package: bytea('package').notNull(),
    lastResort: boolean('last_resort').notNull().default(false),
    expiresAt: time('expires_at').notNull(),
    claimedAt: time('claimed_at'),
  },
  (table) => [
    uniqueIndex('chat_key_packages_last')
      .on(table.deviceId)
      .where(sql`${table.lastResort}`),
  ],
);

/** A device that asks to be let in. `session_id` is its own session. */
export const chatPairings = pgTable(
  'chat_pairings',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    offer: bytea('offer').notNull(),
    answer: bytea('answer'),
    place: bigint('place', { mode: 'number' }),
    expiresAt: time('expires_at').notNull(),
    usedAt: time('used_at'),
  },
  (table) => [uniqueIndex('chat_pairings_session').on(table.sessionId)],
);

/** What a device signs once after a new sign-in, to be the device of that session. */
export const chatDeviceProofs = pgTable('chat_device_proofs', {
  sessionId: uuid('session_id').primaryKey(),
  accountId: uuid('account_id').notNull(),
  value: bytea('value').notNull(),
  expiresAt: time('expires_at').notNull(),
});

/**
 * One for each chat. `lists` is one higher whenever somebody comes or goes or the devices of somebody in
 * it change, and `change_due` says who, if anybody, has to make a change before the next text.
 *
 * Both only save a sender a useless text. What decides who can read is inside the encryption: every
 * device compares the lists itself. Nothing that has to be safe may lean on these two.
 */
export const chatQueues = pgTable(
  'chat_queues',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind').notNull(),
    conversationId: uuid('conversation_id'),
    roomId: uuid('room_id'),
    accountId: uuid('account_id'),
    period: integer('period').notNull().default(1),
    /** The lowest number of the next period, where that is not simply one more: after a restore. */
    nextPeriod: integer('next_period'),
    epoch: bigint('epoch', { mode: 'number' }).notNull().default(0),
    headPlace: bigint('head_place', { mode: 'number' }).notNull().default(0),
    lastText: bigint('last_text', { mode: 'number' }).notNull().default(0),
    endedPlace: bigint('ended_place', { mode: 'number' }).notNull().default(0),
    endedChange: bigint('ended_change', { mode: 'number' }).notNull().default(0),
    lists: bigint('lists', { mode: 'number' }).notNull().default(1),
    changeDue: text('change_due').notNull().default('all'),
    renewalsFirst: integer('renewals_first').notNull().default(0),
    renewalsOn: date('renewals_on', { mode: 'string' }),
    renewals: integer('renewals').notNull().default(0),
    changesHour: time('changes_hour'),
    changes: integer('changes').notNull().default(0),
    /** Of a group: until a new period has begun, and for two minutes, this device alone writes there. */
    heldFor: uuid('held_for'),
    heldSince: time('held_since'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('chat_queues_conversation')
      .on(table.conversationId)
      .where(sql`${table.conversationId} is not null`),
    uniqueIndex('chat_queues_room')
      .on(table.roomId)
      .where(sql`${table.roomId} is not null`),
    uniqueIndex('chat_queues_account')
      .on(table.accountId)
      .where(sql`${table.accountId} is not null`),
  ],
);

/**
 * What waits to be fetched, once for all devices. Nothing says who sent it, but for a change of a group:
 * a device that cannot read one has to be able to say whose it was.
 */
export const chatEnvelopes = pgTable(
  'chat_envelopes',
  {
    queueId: uuid('queue_id').notNull(),
    place: bigint('place', { mode: 'number' }).notNull(),
    period: integer('period').notNull(),
    epoch: bigint('epoch', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    messageId: uuid('message_id'),
    removeHash: bytea('remove_hash'),
    bytes: bytea('bytes'),
    senderId: uuid('sender_id'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'chat_envelopes_pkey', columns: [table.queueId, table.place] }),
    uniqueIndex('chat_envelopes_message')
      .on(table.messageId, table.queueId)
      .where(sql`${table.messageId} is not null`),
  ],
);

/**
 * How far each device has read, and the last number it sent. `out`: not in the group of this period; it
 * may still fetch what it has not read.
 */
export const chatCursors = pgTable(
  'chat_cursors',
  {
    queueId: uuid('queue_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    status: text('status').notNull().default('active'),
    fetchedPlace: bigint('fetched_place', { mode: 'number' }).notNull().default(0),
    /** Where the device came in. Nothing of before is given to it. */
    camePlace: bigint('came_place', { mode: 'number' }).notNull().default(0),
    sendNumber: bigint('send_number', { mode: 'number' }).notNull().default(0),
    pausedPlace: bigint('paused_place', { mode: 'number' }),
    skipped: places('skipped').notNull().default('{}'),
    rejoinPackage: bytea('rejoin_package'),
  },
  (table) => [primaryKey({ name: 'chat_cursors_pkey', columns: [table.queueId, table.deviceId] })],
);

/**
 * What a person has said about a chat of two: up to which message it was read, and up to which place it
 * was deleted. Who and when, and never what.
 */
export const chatPeople = pgTable(
  'chat_people',
  {
    queueId: uuid('queue_id').notNull(),
    accountId: uuid('account_id').notNull(),
    readMessage: uuid('read_message'),
    clearedPlace: bigint('cleared_place', { mode: 'number' }).notNull().default(0),
    /** In a group, as the last roster has it: the role in the keys, and which change gave it. */
    role: text('role'),
    since: bigint('since', { mode: 'number' }),
    /** Of what is counted for a whole group, how much was this person's: by the day, and by the hour. */
    renewals: integer('renewals').notNull().default(0),
    renewalsSince: time('renewals_since'),
    changes: integer('changes').notNull().default(0),
    changesSince: time('changes_since'),
    /** In a group: with which number of `lists` something of this person moved last. Null: not known. */
    moved: bigint('moved', { mode: 'number' }),
  },
  (table) => [primaryKey({ name: 'chat_people_pkey', columns: [table.queueId, table.accountId] })],
);

/** Encrypted objects. The store of objects has the bytes, and nothing says what they are. */
export const chatSealedFiles = pgTable(
  'chat_sealed_files',
  {
    id: uuid('id').primaryKey(),
    queueId: uuid('queue_id'),
    messageId: uuid('message_id'),
    accountId: uuid('account_id'),
    objectKey: text('object_key').notNull(),
    sealedBytes: bigint('sealed_bytes', { mode: 'number' }).notNull(),
    state: text('state').notNull().default('uploading'),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [unique('chat_sealed_files_object_key_key').on(table.objectKey)],
);

/** The sealed copies of people's chats: the one that counts, and those that were set aside for some weeks. */
export const chatCopies = pgTable('chat_copies', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id').notNull(),
  identity: bytea('identity').notNull(),
  state: text('state').notNull().default('current'),
  version: integer('version').notNull(),
  keyHash: bytea('key_hash').notNull(),
  highest: integer('highest').notNull().default(0),
  bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
  turnDue: boolean('turn_due').notNull().default(false),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  asideAt: time('aside_at'),
});

/** The key of a copy, sealed for each device and each passkey, and for some weeks the passkeys' ones of before. */
export const chatCopyKeys = pgTable(
  'chat_copy_keys',
  {
    copyId: uuid('copy_id').notNull(),
    toId: uuid('to_id').notNull(),
    version: integer('version').notNull(),
    sealed: bytea('sealed').notNull(),
    goneAt: time('gone_at'),
  },
  (table) => [
    primaryKey({
      name: 'chat_copy_keys_pkey',
      columns: [table.copyId, table.toId, table.version],
    }),
  ],
);

/** The signing keys of passkeys, each sealed with the passkey itself. */
export const chatPasskeyKeys = pgTable(
  'chat_passkey_keys',
  {
    accountId: uuid('account_id').notNull(),
    identity: bytea('identity').notNull(),
    keyId: uuid('key_id').notNull(),
    credential: bytea('credential').notNull(),
    sealed: bytea('sealed').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
    goneAt: time('gone_at'),
  },
  (table) => [
    primaryKey({
      name: 'chat_passkey_keys_pkey',
      columns: [table.accountId, table.identity, table.keyId],
    }),
  ],
);

export const chatCopyPieces = pgTable(
  'chat_copy_pieces',
  {
    id: uuid('id').primaryKey(),
    copyId: uuid('copy_id'),
    number: integer('number').notNull(),
    revision: integer('revision').notNull(),
    keyVersion: integer('key_version').notNull(),
    state: text('state').notNull(),
    deviceId: uuid('device_id'),
    bytes: integer('bytes').notNull(),
    data: bytea('data'),
    objectKey: text('object_key'),
    createdAt: time('created_at').notNull().defaultNow(),
    replacedAt: time('replaced_at'),
  },
  (table) => [unique('chat_copy_pieces_object_key_key').on(table.objectKey)],
);

/** The pieces of the trees of all groups, by the hash of their bytes. A change alters few of them. */
export const chatTreePieces = pgTable(
  'chat_tree_pieces',
  {
    hash: bytea('hash').primaryKey(),
    body: bytea('body'),
    objectKey: text('object_key'),
    bytes: integer('bytes').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [unique('chat_tree_pieces_object_key_key').on(table.objectKey)],
);

/** What a start or a change has for all devices it brings in. It goes with the last that took it. */
export const chatInvitations = pgTable(
  'chat_invitations',
  {
    queueId: uuid('queue_id').notNull(),
    place: bigint('place', { mode: 'number' }).notNull(),
    welcome: bytea('welcome').notNull(),
    roster: bytea('roster').notNull(),
    tree: byteaList('tree').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ name: 'chat_invitations_pkey', columns: [table.queueId, table.place] })],
);

/** What one of them needs beside it, until it has taken it. */
export const chatWelcomes = pgTable(
  'chat_welcomes',
  {
    queueId: uuid('queue_id').notNull(),
    place: bigint('place', { mode: 'number' }).notNull(),
    deviceId: uuid('device_id').notNull(),
    secrets: bytea('secrets').notNull(),
  },
  (table) => [
    primaryKey({
      name: 'chat_welcomes_pkey',
      columns: [table.queueId, table.place, table.deviceId],
    }),
  ],
);

export const PROTECTED_STORE_TABLES = [
  chatDevices,
  chatIdentities,
  chatDeviceLists,
  chatKeyPackages,
  chatPairings,
  chatDeviceProofs,
  chatQueues,
  chatEnvelopes,
  chatCursors,
  chatPeople,
  chatSealedFiles,
  chatCopies,
  chatCopyKeys,
  chatPasskeyKeys,
  chatCopyPieces,
  chatTreePieces,
  chatInvitations,
  chatWelcomes,
] as const;

/**
 * One for each browser with private chats whose key has the server's part. `aside_at`: another browser or
 * phone has signed out everywhere since. The row stays when that is over, so that the part is given to
 * nobody any more. `aside_identity`: the list that was current then, whose devices may open it again.
 */
export const chatStores = pgTable(
  'chat_stores',
  {
    accountId: uuid('account_id').notNull(),
    id: uuid('id').notNull(),
    /** The session that had its part last. It may be over. */
    sessionId: uuid('session_id'),
    asideAt: time('aside_at'),
    asideIdentity: bytea('aside_identity'),
    /** When a yes was last given since then. It has no end then, and stays aside for every other session. */
    openedAt: time('opened_at'),
    /** When the account brought its number in. Null: a restored server read it in its log. */
    knownAt: time('known_at'),
    /** `fresh_start`: nobody closed it on purpose, and "This wasn't me" gives it back. Null: its person did. */
    asideCause: text('aside_cause'),
  },
  (table) => [primaryKey({ name: 'chat_stores_pkey', columns: [table.accountId, table.id] })],
);

/**
 * The sessions that asked for the part of a store while it was set aside, and which of them got a yes. A row
 * goes with its store, and the application lets it go with its session as well.
 */
export const chatStoreAsks = pgTable(
  'chat_store_asks',
  {
    accountId: uuid('account_id').notNull(),
    storeId: uuid('store_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    askedAt: time('asked_at').notNull(),
    browser: text('browser'),
    system: text('system'),
    openedAt: time('opened_at'),
  },
  (table) => [
    primaryKey({
      name: 'chat_store_asks_pkey',
      columns: [table.accountId, table.storeId, table.sessionId],
    }),
  ],
);

/** Apart from the others: only an application that gives such parts has them. */
export const PROTECTED_PART_TABLES = [chatStoreAsks, chatStores] as const;
