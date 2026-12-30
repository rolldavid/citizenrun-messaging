-- The database of the tests: the tables of messaging as the application makes them, with all their
-- rules and indexes, and small stand-ins for the tables that are the application's alone.

create table users (id uuid primary key, status text not null default 'active', dm_policy text not null default 'everyone', created_at timestamptz not null default now());
create table uploads (
  id uuid primary key,
  user_id uuid not null references users (id) on delete cascade,
  key text not null unique,
  kind text not null,
  purpose text not null default 'chat',
  platform text not null default 'web',
  content_type text not null,
  max_bytes bigint not null default 100,
  object_deleted_at timestamptz
);
create table blocks (
  blocker_id uuid not null references users (id) on delete cascade,
  blocked_id uuid not null references users (id) on delete cascade,
  primary key (blocker_id, blocked_id)
);
create index blocks_blocked on blocks (blocked_id);
create table follows (
  follower_id uuid not null references users (id) on delete cascade,
  target_type text not null,
  target_id uuid not null,
  primary key (follower_id, target_type, target_id)
);
-- A record that was joined to another one leads to that one.
create table test_records (
  id uuid primary key,
  kind text not null,
  leads_to uuid,
  standing text not null default 'current'
);
-- What a report ('report') or a court ('hold') needs, for good or until a time.
create table test_keeps (what text not null, target_id uuid not null, until timestamptz);
create table test_switches (key text primary key, enabled boolean not null);
-- What the servers were told and what was settled: rows of the transaction that did it.
create table test_told (place bigint generated always as identity primary key, note jsonb not null);

CREATE TABLE "room_invitations" (
	"id" uuid PRIMARY KEY,
	"room_id" uuid NOT NULL,
	"inviter_id" uuid NOT NULL,
	"invitee_id" uuid NOT NULL,
	"group_name" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"silent" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "room_invitations_pair_check" CHECK ("inviter_id" <> "invitee_id"),
	CONSTRAINT "room_invitations_status_check" CHECK ("status" in ('pending', 'accepted', 'declined', 'revoked', 'expired')),
	CONSTRAINT "room_invitations_name_check" CHECK (char_length("group_name") between 1 and 320)
);
CREATE TABLE "room_join_intents" (
	"user_id" uuid,
	"subject_kind" text,
	"subject_id" uuid,
	"source" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "room_join_intents_pkey" PRIMARY KEY("user_id","subject_kind","subject_id"),
	CONSTRAINT "room_join_intents_kind_check" CHECK ("subject_kind" in ('office', 'person')),
	CONSTRAINT "room_join_intents_source_check" CHECK ("source" in ('follow', 'fill_in'))
);
CREATE TABLE "room_members" (
	"room_id" uuid,
	"user_id" uuid,
	"ref" uuid DEFAULT gen_random_uuid() NOT NULL CONSTRAINT "room_members_ref_key" UNIQUE,
	"role" text DEFAULT 'member' NOT NULL,
	"role_since" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"entry" text NOT NULL,
	"via_subject_id" uuid,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"history_floor" bigint DEFAULT 0 NOT NULL,
	"last_read_position" bigint DEFAULT 0 NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"last_sent_at" timestamp with time zone,
	"last_visible_at" timestamp with time zone,
	CONSTRAINT "room_members_pkey" PRIMARY KEY("room_id","user_id"),
	CONSTRAINT "room_members_role_check" CHECK ("role" in ('owner', 'admin', 'member')),
	CONSTRAINT "room_members_status_check" CHECK ("status" in ('active', 'left', 'removed')),
	CONSTRAINT "room_members_entry_check" CHECK ("entry" in ('follow', 'discuss', 'fill_in', 'invite', 'created')),
	CONSTRAINT "room_members_epoch_check" CHECK ("epoch" >= 1),
	CONSTRAINT "room_members_ended_check" CHECK (("status" = 'active') = ("ended_at" is null))
);
CREATE TABLE "room_sanctions" (
	"id" uuid PRIMARY KEY,
	"room_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"until" timestamp with time zone,
	"reason" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" uuid,
	CONSTRAINT "room_sanctions_kind_check" CHECK ("kind" in ('ban', 'read_only')),
	CONSTRAINT "room_sanctions_reason_check" CHECK ("reason" ~ '^[a-z_]{1,40}$')
);
CREATE TABLE "room_seats" (
	"room_id" uuid PRIMARY KEY,
	"member_limit" integer NOT NULL,
	"active_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "room_seats_count_check" CHECK ("active_count" >= 0 and "member_limit" >= 0)
);
CREATE TABLE "rooms" (
	"id" uuid PRIMARY KEY,
	"kind" text NOT NULL,
	"subject_kind" text,
	"subject_id" uuid,
	"name" text,
	"state" text DEFAULT 'open' NOT NULL,
	"slow_mode_seconds" integer DEFAULT 0 NOT NULL,
	"head_position" bigint DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"reset_revision" bigint DEFAULT 0 NOT NULL,
	"last_message_id" uuid,
	"last_position" bigint,
	"last_message_at" timestamp with time zone,
	"last_sender_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rooms_kind_check" CHECK ("kind" in ('discussion', 'group')),
	CONSTRAINT "rooms_subject_kind_check" CHECK ("subject_kind" in ('office', 'person')),
	CONSTRAINT "rooms_shape_check" CHECK (case when "kind" = 'discussion'
      then "subject_kind" is not null and "subject_id" is not null and "name" is null
      else "subject_kind" is null and "subject_id" is null and "name" is not null end),
	CONSTRAINT "rooms_name_check" CHECK (char_length("name") between 1 and 320),
	CONSTRAINT "rooms_reset_check" CHECK ("reset_revision" between 0 and "revision"),
	CONSTRAINT "rooms_state_check" CHECK ("state" in ('open', 'read_only', 'archived', 'hidden')),
	CONSTRAINT "rooms_slow_check" CHECK ("slow_mode_seconds" between 0 and 3600),
	CONSTRAINT "rooms_numbers_check" CHECK ("head_position" >= 0 and "revision" >= "head_position")
);
CREATE UNIQUE INDEX "room_invitations_pending" ON "room_invitations" ("room_id","invitee_id") WHERE "status" = 'pending';

CREATE INDEX "room_invitations_invitee" ON "room_invitations" ("invitee_id","created_at" DESC) WHERE "status" = 'pending';

CREATE INDEX "room_invitations_invitee_all" ON "room_invitations" ("invitee_id","room_id");

CREATE INDEX "room_invitations_inviter" ON "room_invitations" ("inviter_id","created_at");

CREATE INDEX "room_invitations_room" ON "room_invitations" ("room_id","status");

CREATE INDEX "room_invitations_expires" ON "room_invitations" ("expires_at");

CREATE INDEX "room_join_intents_next" ON "room_join_intents" ("next_at");

CREATE INDEX "room_members_user" ON "room_members" ("user_id","room_id") WHERE "status" = 'active';

CREATE INDEX "room_members_room" ON "room_members" ("room_id","role_since","user_id") WHERE "status" = 'active';

CREATE INDEX "room_members_ended" ON "room_members" ("user_id") WHERE "status" <> 'active';

CREATE UNIQUE INDEX "room_members_owner" ON "room_members" ("room_id") WHERE "role" = 'owner' and "status" = 'active';

CREATE UNIQUE INDEX "room_sanctions_one" ON "room_sanctions" ("room_id","user_id","kind") WHERE "lifted_at" is null;

CREATE INDEX "room_sanctions_user" ON "room_sanctions" ("user_id") WHERE "lifted_at" is null;

CREATE INDEX "room_sanctions_lifted" ON "room_sanctions" ("lifted_at") WHERE "lifted_at" is not null;

CREATE UNIQUE INDEX "rooms_subject" ON "rooms" ("subject_kind","subject_id") WHERE "subject_id" is not null;

ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE;

ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_inviter_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_invitee_id_fkey" FOREIGN KEY ("invitee_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "room_join_intents" ADD CONSTRAINT "room_join_intents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "room_members" ADD CONSTRAINT "room_members_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE;

ALTER TABLE "room_members" ADD CONSTRAINT "room_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "room_sanctions" ADD CONSTRAINT "room_sanctions_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE;

ALTER TABLE "room_sanctions" ADD CONSTRAINT "room_sanctions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;

ALTER TABLE "room_sanctions" ADD CONSTRAINT "room_sanctions_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;

ALTER TABLE "room_sanctions" ADD CONSTRAINT "room_sanctions_lifted_by_fkey" FOREIGN KEY ("lifted_by") REFERENCES "users"("id") ON DELETE SET NULL;

ALTER TABLE "room_seats" ADD CONSTRAINT "room_seats_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE;

ALTER TABLE "rooms" SET (fillfactor = 50, autovacuum_vacuum_threshold = 50, autovacuum_vacuum_scale_factor = 0.01);

ALTER TABLE "room_seats" SET (fillfactor = 50, autovacuum_vacuum_threshold = 50, autovacuum_vacuum_scale_factor = 0.01);

CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY,
	"user_a" uuid NOT NULL,
	"user_b" uuid NOT NULL,
	"status" text NOT NULL,
	"requested_by" uuid NOT NULL,
	"declined_at" timestamp with time zone,
	"last_message_at" timestamp with time zone,
	"last_message_id" uuid,
	"last_sender_id" uuid,
	"last_preview" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_pair_key" UNIQUE("user_a","user_b"),
	CONSTRAINT "conversations_pair_order_check" CHECK ("user_a" < "user_b"),
	CONSTRAINT "conversations_status_check" CHECK ("status" in ('request', 'active', 'declined')),
	CONSTRAINT "conversations_requested_by_check" CHECK ("requested_by" in ("user_a", "user_b"))
);

CREATE TABLE "conversation_members" (
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"last_read_id" uuid,
	"muted" boolean DEFAULT false NOT NULL,
	"cleared_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_members_pkey" PRIMARY KEY("conversation_id","user_id")
);

CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY,
	"conversation_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"body" text,
	"upload_id" uuid,
	"media_key" text,
	"media" jsonb,
	"shared_type" text,
	"shared_id" uuid,
	"status" text DEFAULT 'sent' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_shared_type_check" CHECK ("shared_type" in ('post', 'office', 'person', 'user')),
	CONSTRAINT "messages_shared_pair_check" CHECK (("shared_type" is null) = ("shared_id" is null)),
	CONSTRAINT "messages_status_check" CHECK ("status" in ('processing', 'sent', 'hidden', 'blocked'))
);

CREATE INDEX "conversations_user_a" ON "conversations" ("user_a","last_message_at" DESC NULLS LAST,"id");
CREATE INDEX "conversations_user_b" ON "conversations" ("user_b","last_message_at" DESC NULLS LAST,"id");
CREATE INDEX "conversations_requested_by" ON "conversations" ("requested_by","id");
CREATE INDEX "conversation_members_user" ON "conversation_members" ("user_id");
CREATE INDEX "messages_thread" ON "messages" ("conversation_id","id");
CREATE INDEX "messages_purge" ON "messages" ("deleted_at") WHERE "deleted_at" is not null and ("body" is not null or "media_key" is not null);
CREATE INDEX "messages_sender" ON "messages" ("sender_id","id");
CREATE INDEX "messages_upload" ON "messages" ("upload_id") WHERE "upload_id" is not null;
CREATE INDEX "messages_media_unsettled" ON "messages" ("id") WHERE "status" in ('processing', 'blocked') and "media_key" is not null;
CREATE INDEX "messages_shared_user" ON "messages" ("shared_id") WHERE "shared_type" = 'user';
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_a_fkey" FOREIGN KEY ("user_a") REFERENCES "users"("id") ON DELETE CASCADE;
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_b_fkey" FOREIGN KEY ("user_b") REFERENCES "users"("id") ON DELETE CASCADE;
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE CASCADE;
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE;
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL;

CREATE TABLE "chat_attachments" (
	"id" uuid PRIMARY KEY,
	"room_message_id" uuid CONSTRAINT "chat_attachments_room_message_id_key" UNIQUE,
	"message_id" uuid CONSTRAINT "chat_attachments_message_id_key" UNIQUE,
	"upload_id" uuid CONSTRAINT "chat_attachments_upload_id_key" UNIQUE,
	"kind" text NOT NULL,
	"state" text DEFAULT 'processing' NOT NULL,
	"object_key" text NOT NULL,
	"thumb_key" text,
	"poster_key" text,
	"name" text,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"blurhash" text,
	"sha256" text,
	"dhash" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"object_deleted_at" timestamp with time zone,
	CONSTRAINT "chat_attachments_target_check" CHECK (num_nonnulls("room_message_id", "message_id") = 1),
	CONSTRAINT "chat_attachments_kind_check" CHECK ("kind" in ('photo', 'video', 'file')),
	CONSTRAINT "chat_attachments_state_check" CHECK ("state" in ('processing', 'ready', 'blocked')),
	CONSTRAINT "chat_attachments_name_check" CHECK (char_length("name") between 1 and 160),
	CONSTRAINT "chat_attachments_size_check" CHECK ("size_bytes" > 0),
	CONSTRAINT "chat_attachments_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);
CREATE TABLE "room_messages" (
	"id" uuid PRIMARY KEY,
	"room_id" uuid NOT NULL,
	"position" bigint,
	"revision" bigint NOT NULL,
	"sent_revision" bigint,
	"sender_id" uuid,
	"send_key" uuid NOT NULL,
	"body" text,
	"reply_to_id" uuid,
	"shared_type" text,
	"shared_id" uuid,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"removed_by" text,
	"purged_at" timestamp with time zone,
	CONSTRAINT "room_messages_body_check" CHECK (char_length("body") between 1 and 2000),
	CONSTRAINT "room_messages_shared_type_check" CHECK ("shared_type" in ('office', 'person')),
	CONSTRAINT "room_messages_shared_pair_check" CHECK (("shared_type" is null) = ("shared_id" is null)),
	CONSTRAINT "room_messages_status_check" CHECK ("status" in ('processing', 'sent', 'held', 'blocked')),
	CONSTRAINT "room_messages_position_check" CHECK (("position" is null) = ("status" in ('processing', 'blocked')) and ("position" is null) = ("posted_at" is null)),
	CONSTRAINT "room_messages_removed_check" CHECK ("removed_by" in ('author', 'group_admin', 'platform') and ("removed_by" is null) = ("deleted_at" is null)),
	CONSTRAINT "room_messages_sent_check" CHECK ("status" <> 'sent' or "sent_revision" is not null)
);
CREATE INDEX "chat_attachments_blocked" ON "chat_attachments" ("created_at") WHERE "state" = 'blocked' and "object_deleted_at" is null;

CREATE UNIQUE INDEX "room_messages_send" ON "room_messages" ("room_id","sender_id","send_key");

CREATE UNIQUE INDEX "room_messages_position" ON "room_messages" ("room_id","position");

CREATE INDEX "room_messages_revision" ON "room_messages" ("room_id","revision");

CREATE INDEX "room_messages_sender" ON "room_messages" ("sender_id","room_id","id");

CREATE INDEX "room_messages_held" ON "room_messages" ("room_id","id") WHERE "status" = 'held';

CREATE INDEX "room_messages_purge" ON "room_messages" ("deleted_at") WHERE "deleted_at" is not null and "purged_at" is null;

CREATE INDEX "room_messages_reply" ON "room_messages" ("reply_to_id") WHERE "reply_to_id" is not null;

ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachments_room_message_id_fkey" FOREIGN KEY ("room_message_id") REFERENCES "room_messages"("id") ON DELETE CASCADE;

ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE;

ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachments_upload_id_fkey" FOREIGN KEY ("upload_id") REFERENCES "uploads"("id") ON DELETE SET NULL;

ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE;

ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE SET NULL;

ALTER TABLE "room_messages" ADD CONSTRAINT "room_messages_reply_to_id_fkey" FOREIGN KEY ("reply_to_id") REFERENCES "room_messages"("id") ON DELETE SET NULL;

DROP INDEX "chat_attachments_blocked";

CREATE INDEX "chat_attachments_unsettled" ON "chat_attachments" ("created_at") WHERE "state" <> 'ready' and "object_deleted_at" is null;
