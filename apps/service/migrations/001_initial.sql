-- Accounts, installations and sign-in. Times are whole seconds on the service clock.

create table service_secret (
  id boolean primary key default true check (id),
  hmac_key bytea not null
);

create table accounts (
  id uuid primary key,
  -- Normalized address. Stored here only and never returned by any API.
  email text not null,
  email_hash text not null unique,
  username text unique,
  read_indicators boolean not null default true,
  read_indicators_changed_at bigint,
  -- The last generation issued. The next enrollment uses generation + 1.
  generation integer not null default 0,
  created_at bigint not null
);

create table sign_in_codes (
  id bigserial primary key,
  email_hash text not null,
  code_hash text not null,
  expires_at bigint not null,
  attempts integer not null default 0,
  used boolean not null default false,
  created_at bigint not null
);
create index sign_in_codes_email on sign_in_codes (email_hash, id desc);

create table grants (
  token_hash text primary key,
  account_id uuid not null references accounts (id) on delete cascade,
  expires_at bigint not null
);

create table installations (
  id uuid primary key,
  account_id uuid not null references accounts (id) on delete cascade,
  kind text not null check (kind in ('browser', 'iphone')),
  generation integer not null check (generation > 0),
  status text not null check (status in ('active', 'retired')),
  request_id uuid not null,
  device_id text not null unique,
  enrolled_at bigint not null,
  retired_at bigint,
  unique (account_id, request_id),
  unique (account_id, generation)
);
-- One active installation per account. Not deferrable: the old one must retire first.
create unique index installations_one_active on installations (account_id) where status = 'active';

-- Sessions have no foreign key so that a session of a deleted or retired installation can still
-- be recognized and answered with `installation_retired`.
create table sessions (
  token_hash text primary key,
  installation_id uuid not null,
  created_at bigint not null
);
create index sessions_installation on sessions (installation_id);

-- One global sequence orders everything sync reports. Writers take an exclusive advisory lock
-- before drawing from it and hold it to commit, so sequence order is commit order.
create sequence change_seq;

create table changes (
  seq bigint primary key,
  account_id uuid not null,
  kind text not null,
  ref text
);
create index changes_account on changes (account_id, seq);
