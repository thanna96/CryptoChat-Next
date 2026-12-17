-- Marks a message the service dropped undelivered because the recipient's installation was
-- replaced or signed out, so its sender can be told. Rows from before this migration stay false
-- and keep the behaviour they had.

alter table messages add column dropped boolean not null default false;
