-- A grant enrolls one installation. `request_id` names the enrollment it was used for, so a retry
-- after a lost reply still works and any other use is refused.
alter table grants add column request_id uuid;

-- Sync log rows used to outlive the messages they name. A message ID holds its send time.
delete from changes where kind in ('message', 'envelope')
  and ref not in (select id::text from messages);
