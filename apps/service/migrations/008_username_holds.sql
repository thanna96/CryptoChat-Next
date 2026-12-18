-- Usernames of deleted accounts, held so nobody can take one over and pass as its former owner.
-- Only a keyed hash of the name and the end of the hold are kept: no address, account or time of
-- deletion. Expired rows are ignored on read and removed by the sweep.

create table username_holds (
  name_hash text primary key,
  until bigint not null
);
create index username_holds_until on username_holds (until);
