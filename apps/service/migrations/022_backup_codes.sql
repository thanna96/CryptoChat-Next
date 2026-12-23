-- A long code that is mailed once an address has used up its sign-in codes, so nobody can lock its
-- owner out by asking for codes or guessing them. Only a keyed hash of it is kept.
create table backup_codes (
  code_hash text primary key,
  email_hash text not null,
  expires_at bigint not null
);

create index backup_codes_email on backup_codes (email_hash);
create index backup_codes_expiry on backup_codes (expires_at);
