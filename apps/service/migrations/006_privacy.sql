-- Privacy controls. Each side's block boundary: when it last blocked the other person. Every copy
-- accepted before it is gone from that side for good, and the service refuses a queued message
-- attempted before it, so an unblock never restores earlier history.
alter table conversations
  add column low_cleared_at bigint,
  add column high_cleared_at bigint,
  -- When each side last reported the other. A repeat within the retention period adds no row.
  add column low_reported_at bigint,
  add column high_reported_at bigint;

-- Reports are deleted after the retention period.
create index reports_created on reports (created_at);
