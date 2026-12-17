-- Rate-limit windows of the hosted service, so its limits hold across restarts and deploys. The
-- key is a keyed hash of the rule and what it counts (a client address, account or pair), never
-- the value itself. Ended windows are deleted by the periodic sweep.

create table rate_windows (
  key text primary key,
  window_end bigint not null,
  count integer not null
);

create index rate_windows_end on rate_windows (window_end);
