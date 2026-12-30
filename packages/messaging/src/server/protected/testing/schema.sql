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
  confirmation bytea,
  confirmed_at timestamptz,
  constraint chat_identities_pkey primary key (account_id, identity),
  constraint chat_identities_state_check check (state in ('current', 'replaced')),
  constraint chat_identities_number_check check (list_number >= 1),
  constraint chat_identities_confirmed_check check ((confirmation is null) = (confirmed_at is null))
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
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint chat_pairings_used_check check ((answer is null) = (used_at is null))
);
create index chat_pairings_account on chat_pairings (account_id);
create unique index chat_pairings_session on chat_pairings (session_id);
create index chat_pairings_expires on chat_pairings (expires_at);

create table chat_challenges (
  session_id uuid primary key,
  challenge bytea not null,
  count bigint not null default 0,
  expires_at timestamptz not null,
  constraint chat_challenges_size_check check (octet_length(challenge) = 32)
);
create index chat_challenges_expires on chat_challenges (expires_at);
