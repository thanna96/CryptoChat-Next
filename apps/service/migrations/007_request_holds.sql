-- Stops repeat contact requests from one account to another. A decline holds further requests
-- until `until`. Withdrawing a request the other person had blocked keeps the block as a hold with
-- no end. The other person can still send a request, which clears it. Rows go with either account.

create table request_holds (
  requester uuid not null references accounts (id) on delete cascade,
  target uuid not null references accounts (id) on delete cascade,
  until bigint,
  primary key (requester, target)
);
create index request_holds_target on request_holds (target);
