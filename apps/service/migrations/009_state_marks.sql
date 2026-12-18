-- Rollback check. The highest local state counters each installation reported, and the page
-- loads (runs) it reported from. A run is a random identifier with no link to a person, device
-- or time. See `stateHeader` in packages/contracts/src/live.ts.

alter table installations add column state_crypto bigint not null default 0;
alter table installations add column state_app bigint not null default 0;

create table installation_runs (
  id bigserial primary key,
  installation_id uuid not null references installations (id) on delete cascade,
  run_id uuid not null,
  unique (installation_id, run_id)
);
