-- One row per message. The envelope is addressed to one recipient installation and is never
-- re-addressed. `ciphertext` is dropped when the row is cleared.

create table messages (
  id uuid primary key,
  seq bigint not null,
  conversation_id uuid not null references conversations (id) on delete cascade,
  sender_account uuid not null references accounts (id) on delete cascade,
  recipient_account uuid not null references accounts (id) on delete cascade,
  recipient_installation uuid,
  ciphertext jsonb,
  ciphertext_hash text not null,
  accepted_at bigint not null,
  deadline bigint not null,
  fetched_at bigint,
  delivered_at bigint,
  read_at bigint,
  show_read boolean not null default false,
  cleared boolean not null default false
);
create index messages_recipient on messages (recipient_installation, seq) where not cleared;
create index messages_deadline on messages (deadline) where not cleared;
create index messages_sender on messages (sender_account);
create index messages_accepted on messages (accepted_at);
