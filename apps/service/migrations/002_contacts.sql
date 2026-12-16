-- One conversation per pair of accounts. `low` is the smaller account ID.

create table conversations (
  id uuid primary key,
  low uuid not null references accounts (id) on delete cascade,
  high uuid not null references accounts (id) on delete cascade,
  check (low < high),
  unique (low, high),
  status text not null check (status in ('pending', 'accepted')),
  requester uuid not null,
  low_blocked boolean not null default false,
  high_blocked boolean not null default false,
  -- What each side confirmed: the peer generation it compared and its own generation then.
  low_verified_peer integer not null default 0,
  low_verified_own integer not null default 0,
  high_verified_peer integer not null default 0,
  high_verified_own integer not null default 0,
  updated_at bigint not null
);
create index conversations_high on conversations (high);

-- Only the reported account and the reason.
create table reports (
  id bigserial primary key,
  reported_account uuid not null,
  reason text not null check (reason in ('spam', 'harassment', 'impersonation', 'other')),
  created_at bigint not null
);
