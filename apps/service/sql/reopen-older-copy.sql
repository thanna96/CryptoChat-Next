-- Run once against a database restored to an earlier moment, before the service opens it. See
-- docs/hosting.md, "Backups and the deletion rules". It assumes that everything after that moment
-- is unknown: deletions, reads, blocks and replacements may all have been undone.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/service/sql/reopen-older-copy.sql
begin;

-- No message stored in the copy is ever served again.
update messages set ciphertext = null, cleared = true;

-- A replaced or stolen browser may be the active one in the copy. Nobody stays signed in. The
-- session rows stay, so each browser is told that it was retired and erases itself.
update installations set status = 'retired', retired_at = extract(epoch from now())::bigint
  where status = 'active';
delete from grants;
delete from sign_in_codes;

-- Keys, queued events and verifications belong to those installations. Everyone verifies again.
delete from to_device;
delete from to_device_txns;
delete from device_keys;
delete from one_time_keys;
delete from fallback_keys;
delete from cross_signing_keys;
delete from endorsements;
update conversations set low_verified_peer = 0, low_verified_own = 0,
  high_verified_peer = 0, high_verified_own = 0;

commit;

-- Rewrites the tables, so what was removed above is not left in their files.
vacuum (full);
