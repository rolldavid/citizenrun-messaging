import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  bytea,
  date,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// The tables of protected chats, as the statements here rely on them. The application makes them, in
// migrations of its own; `requireDatabase(db, PROTECTED_STORE_TABLES)` compares.

const time = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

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
    confirmation: bytea('confirmation'),
    confirmedAt: time('confirmed_at'),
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
    expiresAt: time('expires_at').notNull(),
    usedAt: time('used_at'),
  },
  (table) => [uniqueIndex('chat_pairings_session').on(table.sessionId)],
);

/** What the next signed act of a session is made over. */
export const chatChallenges = pgTable('chat_challenges', {
  sessionId: uuid('session_id').primaryKey(),
  challenge: bytea('challenge').notNull(),
  count: bigint('count', { mode: 'number' }).notNull().default(0),
  expiresAt: time('expires_at').notNull(),
});

export const PROTECTED_STORE_TABLES = [
  chatDevices,
  chatIdentities,
  chatDeviceLists,
  chatKeyPackages,
  chatPairings,
  chatChallenges,
] as const;
