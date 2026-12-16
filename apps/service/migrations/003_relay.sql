-- Opaque crypto relay. The service stores and forwards what the SDK produces.

create table device_keys (
  installation_id uuid primary key references installations (id) on delete cascade,
  body jsonb not null
);

create table one_time_keys (
  installation_id uuid not null references installations (id) on delete cascade,
  key_id text not null,
  algorithm text not null,
  body jsonb not null,
  primary key (installation_id, key_id)
);

create table fallback_keys (
  installation_id uuid not null references installations (id) on delete cascade,
  key_id text not null,
  algorithm text not null,
  body jsonb not null,
  used boolean not null default false,
  primary key (installation_id, key_id)
);

create table cross_signing_keys (
  account_id uuid not null references accounts (id) on delete cascade,
  kind text not null check (kind in ('master_key', 'self_signing_key', 'user_signing_key')),
  body jsonb not null,
  primary key (account_id, kind)
);

-- Another user's signature on a master key. Returned only to the signer.
create table endorsements (
  signer uuid not null references accounts (id) on delete cascade,
  target uuid not null references accounts (id) on delete cascade,
  key_id text not null,
  signatures jsonb not null,
  primary key (signer, target, key_id)
);

create table to_device (
  seq bigint primary key,
  installation_id uuid not null references installations (id) on delete cascade,
  event jsonb not null
);
create index to_device_installation on to_device (installation_id, seq);

create table to_device_txns (
  installation_id uuid not null references installations (id) on delete cascade,
  txn_id text not null,
  primary key (installation_id, txn_id)
);
