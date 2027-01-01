-- The tables of an application that gives its part of the keys of browsers.

create table chat_stores (
  account_id uuid not null references users (id) on delete cascade,
  id uuid not null,
  session_id uuid,
  aside_at timestamptz,
  aside_identity bytea,
  opened_at timestamptz,
  known_at timestamptz,
  aside_cause text,
  constraint chat_stores_pkey primary key (account_id, id),
  constraint chat_stores_aside_check
    check (aside_at is not null or (aside_identity is null and opened_at is null)),
  constraint chat_stores_cause_check
    check (aside_cause is null or (aside_cause = 'fresh_start' and aside_at is not null))
);

-- An application with a table of sessions lets a row go with its session.
create table chat_store_asks (
  account_id uuid not null,
  store_id uuid not null,
  session_id uuid not null,
  asked_at timestamptz not null,
  browser text,
  system text,
  opened_at timestamptz,
  constraint chat_store_asks_pkey primary key (account_id, store_id, session_id),
  constraint chat_store_asks_store_fkey foreign key (account_id, store_id)
    references chat_stores (account_id, id) on delete cascade
);
