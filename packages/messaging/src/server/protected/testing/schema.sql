-- The tables of protected chats as an application makes them. They stand beside those of the store.

create table chat_devices (
  id uuid primary key,
  account_id uuid not null references users (id) on delete cascade,
  device_class text not null,
  signature_key bytea not null,
  status text not null default 'active',
  session_id uuid,
  last_seen_on date,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  constraint chat_devices_id_check check (id::text ~ ('^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
    || '|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$')),
  constraint chat_devices_class_check check (device_class in ('ios', 'android', 'web')),
  constraint chat_devices_status_check check (status in ('active', 'removed')),
  constraint chat_devices_removed_check check ((status = 'removed') = (removed_at is not null)),
  constraint chat_devices_session_check check (status = 'active' or session_id is null)
);
create index chat_devices_account on chat_devices (account_id) where status = 'active';
create index chat_devices_account_all on chat_devices (account_id);
create unique index chat_devices_session on chat_devices (session_id) where session_id is not null;

create table chat_identities (
  account_id uuid not null references users (id) on delete cascade,
  identity bytea not null,
  state text not null default 'current',
  created_at timestamptz not null default now(),
  list_number integer not null,
  list_hash bytea not null,
  list_state bytea,
  has_recovery_key boolean not null default false,
  -- The newest device that came back with a passkey, and when.
  returned_id uuid,
  returned_at timestamptz,
  constraint chat_identities_pkey primary key (account_id, identity),
  constraint chat_identities_state_check check (state in ('current', 'replaced')),
  constraint chat_identities_number_check check (list_number >= 1),
  constraint chat_identities_returned_check check ((returned_id is null) = (returned_at is null))
);
create unique index chat_identities_current on chat_identities (account_id) where state = 'current';

create table chat_device_lists (
  account_id uuid not null,
  identity bytea not null,
  number integer not null,
  hash bytea not null,
  entry bytea not null,
  created_at timestamptz not null default now(),
  constraint chat_device_lists_pkey primary key (account_id, identity, number),
  constraint chat_device_lists_identity_fkey foreign key (account_id, identity)
    references chat_identities (account_id, identity) on delete cascade,
  constraint chat_device_lists_number_check check (number >= 1)
);
create function chat_device_lists_stand() returns trigger language plpgsql as $$
begin
  raise exception 'An entry of a device list is never changed.';
end $$;
create trigger chat_device_lists_stand before update on chat_device_lists
  for each row execute function chat_device_lists_stand();

create table chat_key_packages (
  id uuid primary key,
  device_id uuid not null references chat_devices (id) on delete cascade,
  package bytea not null,
  last_resort boolean not null default false,
  expires_at timestamptz not null,
  claimed_at timestamptz,
  constraint chat_key_packages_claimed_check check (last_resort or claimed_at is null)
);
create index chat_key_packages_next on chat_key_packages (device_id, expires_at, id);
create unique index chat_key_packages_last on chat_key_packages (device_id) where last_resort;
create index chat_key_packages_expires on chat_key_packages (expires_at);

create table chat_pairings (
  id uuid primary key,
  account_id uuid not null references users (id) on delete cascade,
  session_id uuid not null,
  offer bytea not null,
  answer bytea,
  -- Of the change in the own group that brings the new device in.
  place bigint,
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint chat_pairings_used_check check (
    (answer is null) = (used_at is null) and (place is null) = (used_at is null))
);
create index chat_pairings_account on chat_pairings (account_id);
create unique index chat_pairings_session on chat_pairings (session_id);
create index chat_pairings_expires on chat_pairings (expires_at);

create table chat_device_proofs (
  session_id uuid primary key,
  account_id uuid not null references users (id) on delete cascade,
  value bytea not null,
  expires_at timestamptz not null,
  constraint chat_device_proofs_size_check check (octet_length(value) = 32)
);
create index chat_device_proofs_account on chat_device_proofs (account_id);
create index chat_device_proofs_expires on chat_device_proofs (expires_at);

create table chat_queues (
  id uuid primary key,
  kind text not null,
  conversation_id uuid references conversations (id) on delete cascade,
  room_id uuid references rooms (id) on delete cascade,
  account_id uuid references users (id) on delete cascade,
  period integer not null default 1,
  -- The lowest number of the next period, where that is not simply one more: after a restore.
  next_period integer,
  epoch bigint not null default 0,
  head_place bigint not null default 0,
  -- The place of the newest text; 0 while there is none.
  last_text bigint not null default 0,
  ended_place bigint not null default 0,
  -- The last change among the places that ended; 0 while there is none.
  ended_change bigint not null default 0,
  lists bigint not null default 1,
  change_due text not null default 'all',
  -- Changes that only renewed keys: the first ones, in a group those of its period, then those of a day.
  renewals_first integer not null default 0,
  renewals_on date,
  renewals integer not null default 0,
  -- Others that bring nobody in and take nobody out, by the hour.
  changes_hour timestamptz,
  changes integer not null default 0,
  -- Of a group: until a new period has begun, and for two minutes, this device alone writes there.
  held_for uuid,
  held_since timestamptz,
  created_at timestamptz not null default now(),
  constraint chat_queues_kind_check check (kind in ('dm', 'group', 'own')),
  constraint chat_queues_due_check check (change_due in ('no', 'led', 'all')),
  constraint chat_queues_of_check check (case kind
    when 'dm' then conversation_id is not null and room_id is null and account_id is null
    when 'group' then conversation_id is null and room_id is not null and account_id is null
    else conversation_id is null and room_id is null and account_id is not null end),
  constraint chat_queues_places_check check (
    period >= 1 and epoch >= 0 and ended_change between 0 and ended_place and ended_place <= head_place)
);
create unique index chat_queues_conversation on chat_queues (conversation_id) where conversation_id is not null;
create unique index chat_queues_room on chat_queues (room_id) where room_id is not null;
create unique index chat_queues_account on chat_queues (account_id) where account_id is not null;
create index chat_queues_unswept on chat_queues (id) where ended_place < head_place;
create index chat_queues_age on chat_queues (created_at) where conversation_id is not null;

create table chat_envelopes (
  queue_id uuid not null references chat_queues (id) on delete cascade,
  place bigint not null,
  period integer not null,
  epoch bigint not null,
  kind text not null,
  message_id uuid,
  remove_hash bytea,
  bytes bytea,
  -- Of a change or a start in a group alone: which device sent it.
  sender_id uuid,
  created_at timestamptz not null default now(),
  constraint chat_envelopes_pkey primary key (queue_id, place),
  constraint chat_envelopes_kind_check check (kind in ('text', 'change', 'start')),
  constraint chat_envelopes_text_check check ((kind = 'text') = (message_id is not null and remove_hash is not null)),
  constraint chat_envelopes_sender_check check (sender_id is null or kind <> 'text'),
  constraint chat_envelopes_bytes_check check (case kind
    when 'change' then bytes is not null when 'start' then bytes is null else true end)
);
-- Ciphertext does not get smaller: compressing it is work for nothing.
alter table chat_envelopes alter column bytes set storage external;
create unique index chat_envelopes_message on chat_envelopes (message_id, queue_id) where message_id is not null;

create table chat_cursors (
  queue_id uuid not null references chat_queues (id) on delete cascade,
  -- Without a reference: the place of a device in a group stays when its account is deleted, until a
  -- change has taken its keys out.
  device_id uuid not null,
  status text not null default 'active',
  fetched_place bigint not null default 0,
  -- Where the device came in: nothing of before is given to it, neither the times nor who sent it.
  came_place bigint not null default 0,
  send_number bigint not null default 0,
  -- Where the chat stood when the account was suspended or left the room, and the places it was never
  -- given since.
  paused_place bigint,
  skipped int8multirange not null default '{}',
  rejoin_package bytea,
  constraint chat_cursors_pkey primary key (queue_id, device_id),
  constraint chat_cursors_status_check check (status in ('active', 'out'))
) with (fillfactor = 80);
create table chat_people (
  queue_id uuid not null references chat_queues (id) on delete cascade,
  account_id uuid not null references users (id) on delete cascade,
  read_message uuid,
  cleared_place bigint not null default 0,
  -- In a group, as the last roster has it: the role in the keys, and which change gave it.
  role text,
  since bigint,
  -- Of what is counted for a whole group, how much was this person's: by the day, and by the hour.
  renewals integer not null default 0,
  renewals_since timestamptz,
  changes integer not null default 0,
  changes_since timestamptz,
  -- In a group: with which number of `lists` something of this person moved last. Null: not known.
  moved bigint,
  constraint chat_people_pkey primary key (queue_id, account_id),
  constraint chat_people_role_check check (case when role is null then since is null
    else role in ('owner', 'admin', 'member', 'invited') and since is not null end),
  constraint chat_people_cleared_check check (cleared_place >= 0)
);
create index chat_people_account on chat_people (account_id);
create index chat_cursors_device on chat_cursors (device_id, queue_id);
create index chat_cursors_out on chat_cursors (queue_id, device_id) where status = 'out';
create index chat_cursors_rejoin on chat_cursors (queue_id) where rejoin_package is not null;

create table chat_sealed_files (
  id uuid primary key,
  queue_id uuid references chat_queues (id) on delete set null,
  message_id uuid,
  account_id uuid references users (id) on delete set null,
  object_key text not null unique,
  sealed_bytes bigint not null,
  state text not null default 'uploading',
  created_at timestamptz not null default now(),
  constraint chat_sealed_files_state_check check (state in ('uploading', 'ready', 'used', 'gone')),
  -- Whoever uploaded a file is not known any more once a text or a change has taken it.
  constraint chat_sealed_files_used_check check (state <> 'used' or account_id is null),
  constraint chat_sealed_files_size_check check (sealed_bytes > 0)
);
create index chat_sealed_files_message on chat_sealed_files (message_id) where message_id is not null;
create index chat_sealed_files_queue on chat_sealed_files (queue_id) where queue_id is not null;
create index chat_sealed_files_account on chat_sealed_files (account_id) where account_id is not null;
create index chat_sealed_files_age on chat_sealed_files (created_at) where state <> 'gone';
create index chat_sealed_files_gone on chat_sealed_files (id) where state = 'gone';

create table chat_copies (
  id uuid primary key,
  account_id uuid not null references users (id) on delete cascade,
  -- The list it was written under: after a fresh start the one of before.
  identity bytea not null,
  state text not null default 'current',
  -- Of its key: another one with everybody who goes from the list.
  version integer not null,
  -- Of the public key of that version: every sealed one names it.
  key_hash bytea not null,
  highest integer not null default 0,
  bytes bigint not null default 0,
  -- Somebody left who knows the key: nothing is written before there is another one.
  turn_due boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  aside_at timestamptz,
  constraint chat_copies_state_check check (state in ('current', 'aside')),
  constraint chat_copies_aside_check check ((state = 'aside') = (aside_at is not null)),
  constraint chat_copies_size_check check (version >= 1 and highest >= 0 and bytes >= 0),
  constraint chat_copies_key_hash_check check (octet_length(key_hash) = 48)
);
create unique index chat_copies_current on chat_copies (account_id) where state = 'current';
create index chat_copies_aside on chat_copies (account_id, aside_at) where state = 'aside';
create index chat_copies_aside_at on chat_copies (aside_at) where state = 'aside';

create table chat_copy_keys (
  copy_id uuid not null references chat_copies (id) on delete cascade,
  -- A device or the key of a passkey on the list.
  to_id uuid not null,
  -- Of the key, which goes on with everybody who leaves the list.
  version integer not null,
  sealed bytea not null,
  -- Another one has its place. Only that of a passkey stays then, for some weeks.
  gone_at timestamptz,
  constraint chat_copy_keys_pkey primary key (copy_id, to_id, version)
);
alter table chat_copy_keys alter column sealed set storage external;

create table chat_passkey_keys (
  account_id uuid not null references users (id) on delete cascade,
  identity bytea not null,
  -- The passkey's key on that list, its signing half sealed with the passkey itself.
  key_id uuid not null,
  credential bytea not null,
  sealed bytea not null,
  created_at timestamptz not null default now(),
  -- Given up as the last one, or with its list.
  gone_at timestamptz,
  constraint chat_passkey_keys_pkey primary key (account_id, identity, key_id)
);
alter table chat_passkey_keys alter column sealed set storage external;
create index chat_passkey_keys_gone on chat_passkey_keys (gone_at) where gone_at is not null;

create table chat_copy_pieces (
  id uuid primary key,
  -- Without a copy it is one to delete.
  copy_id uuid references chat_copies (id) on delete set null,
  number integer not null,
  revision integer not null,
  key_version integer not null,
  state text not null,
  -- Who uploads it, until it counts; of a front piece who wrote it, which stands in its own bytes too.
  device_id uuid,
  bytes integer not null,
  -- A small piece stands here itself, a large one in the store of objects.
  data bytea,
  object_key text unique,
  created_at timestamptz not null default now(),
  -- Of a front piece: when one under another key or of another device took its place.
  replaced_at timestamptz,
  constraint chat_copy_pieces_state_check check (state in ('held', 'stored', 'former', 'gone')),
  constraint chat_copy_pieces_former_check check (state <> 'former' or replaced_at is not null),
  constraint chat_copy_pieces_where_check check ((data is null) <> (object_key is null)),
  constraint chat_copy_pieces_device_check
    check ((state = 'held' or number = 0) = (device_id is not null)),
  constraint chat_copy_pieces_size_check check (number >= 0 and revision >= 1 and bytes > 0)
);
alter table chat_copy_pieces alter column data set storage external;
create unique index chat_copy_pieces_number on chat_copy_pieces (copy_id, number) where state = 'stored';
create unique index chat_copy_pieces_held on chat_copy_pieces (copy_id, number, device_id) where state = 'held';
create index chat_copy_pieces_former on chat_copy_pieces (copy_id, key_version) where state = 'former';
create index chat_copy_pieces_replaced on chat_copy_pieces (replaced_at) where state = 'former';
create index chat_copy_pieces_copy on chat_copy_pieces (copy_id);
create index chat_copy_pieces_age on chat_copy_pieces (created_at) where state = 'held';
create index chat_copy_pieces_gone on chat_copy_pieces (id) where copy_id is null;

create table chat_tree_pieces (
  hash bytea primary key,
  -- A small piece stands here itself, a large one in the store of objects.
  body bytea,
  object_key text unique,
  bytes integer not null,
  created_at timestamptz not null default now(),
  constraint chat_tree_pieces_where_check check ((body is null) <> (object_key is null))
);
alter table chat_tree_pieces alter column body set storage external;
create index chat_tree_pieces_age on chat_tree_pieces (created_at);

create table chat_invitations (
  queue_id uuid not null references chat_queues (id) on delete cascade,
  place bigint not null,
  welcome bytea not null,
  roster bytea not null,
  tree bytea[] not null,
  created_at timestamptz not null default now(),
  constraint chat_invitations_pkey primary key (queue_id, place),
  constraint chat_invitations_tree_check check (cardinality(tree) >= 1)
);
create index chat_invitations_tree on chat_invitations using gin (tree);
create index chat_invitations_age on chat_invitations (created_at);

create table chat_welcomes (
  queue_id uuid not null,
  place bigint not null,
  device_id uuid not null references chat_devices (id) on delete cascade,
  secrets bytea not null,
  constraint chat_welcomes_pkey primary key (queue_id, place, device_id),
  constraint chat_welcomes_invitation_fkey foreign key (queue_id, place)
    references chat_invitations (queue_id, place) on delete cascade
);
create index chat_welcomes_device on chat_welcomes (device_id, queue_id);
