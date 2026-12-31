-- The tables of an application that gives its part of the keys of browsers.

create table chat_store_values (
  account_id uuid primary key references users (id) on delete cascade,
  value bytea not null,
  constraint chat_store_values_value_check check (octet_length(value) = 32)
);

create table chat_stores (
  account_id uuid not null references users (id) on delete cascade,
  id uuid not null,
  session_id uuid,
  aside_at timestamptz,
  aside_identity bytea,
  asked_at timestamptz,
  constraint chat_stores_pkey primary key (account_id, id),
  constraint chat_stores_aside_check
    check (aside_at is not null or (aside_identity is null and asked_at is null))
);
