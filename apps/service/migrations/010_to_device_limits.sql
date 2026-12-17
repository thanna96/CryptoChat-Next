-- When each to-device transaction ID was first seen, so IDs past the repeat window can be pruned.
-- Rows from before this migration get 0 and are pruned on the installation's next send.

alter table to_device_txns add column created_at bigint not null default 0;
