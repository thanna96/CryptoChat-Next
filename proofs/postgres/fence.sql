-- Serving fence for the expiry exercise, loaded on top of expiry.sql by the operator.
-- A physical restore always promotes onto a new WAL timeline. The fence records the
-- timeline on which serving was last authorized, so every restored copy starts closed.
-- Every function the device roles can execute, except the clock helpers that operator
-- functions also call, is wrapped to refuse with an error while the fence is closed. The
-- operator opens the fence only after replay passed the last commit held by an independent
-- witness, or after explicitly accepting loss with every payload dropped.
SET search_path = pg_catalog, public, pg_temp;

-- The timeline that new WAL is written on. It changes on every promotion.
CREATE FUNCTION public.wal_timeline() RETURNS integer LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::integer;
$$;

CREATE TABLE public.serving (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    -- Serving is open only on this timeline. NULL keeps it closed.
    timeline integer,
    -- The start of the last witnessed commit record that replay had to pass, if any.
    required pg_lsn,
    replayed pg_lsn,
    -- After a reopening that accepted loss, IDs attempted before this time are refused.
    accept_from timestamptz
);
INSERT INTO serving (timeline) SELECT wal_timeline();

-- Raise unless serving is authorized on the current timeline and every commit of this
-- session waits for the synchronous witness. A session can still lower its own commit
-- durability after the call inside a transaction block; the database cannot prevent that.
CREATE FUNCTION public.fence() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM serving WHERE timeline = wal_timeline()) THEN
        RAISE EXCEPTION 'service closed until recovery is confirmed' USING ERRCODE = '57P03';
    END IF;
    IF current_setting('synchronous_standby_names') = ''
        OR current_setting('synchronous_commit') NOT IN ('on', 'remote_apply') THEN
        RAISE EXCEPTION 'commits must wait for the synchronous witness' USING ERRCODE = '0A000';
    END IF;
END
$$;

-- Wrap every device function in place. The original keeps its body under a new name and
-- loses the device grant.
DO $$
DECLARE
    f record;
BEGIN
    FOR f IN
        SELECT p.proname, p.pronargs, pg_get_function_arguments(p.oid) AS args,
            pg_get_function_identity_arguments(p.oid) AS ident,
            pg_get_function_result(p.oid) AS result
        FROM pg_proc p
        WHERE p.oid = ANY (ARRAY(
            SELECT oid FROM pg_proc
            WHERE pronamespace = 'public'::regnamespace
                AND has_function_privilege('clients', oid, 'EXECUTE')
                AND proname NOT IN ('t', 'hours', 'service_now')))
    LOOP
        EXECUTE format('ALTER FUNCTION public.%I(%s) RENAME TO %I',
            f.proname, f.ident, 'unfenced_' || f.proname);
        EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM clients',
            'unfenced_' || f.proname, f.ident);
        EXECUTE format(
            'CREATE FUNCTION public.%I(%s) RETURNS %s LANGUAGE sql VOLATILE SECURITY DEFINER '
            'SET search_path = pg_catalog, public, pg_temp AS %L',
            f.proname, f.args, f.result,
            format('SELECT fence(); SELECT * FROM public.%I(%s)', 'unfenced_' || f.proname,
                coalesce((SELECT string_agg('$' || i, ', ') FROM generate_series(1, f.pronargs) i), '')));
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO clients', f.proname, f.ident);
    END LOOP;
END
$$;

-- Operator: open a restored database after replay passed the witnessed commit. The
-- position comes from the witness, never from this database. A new synchronous witness
-- must already be connected, so later acknowledgements are witnessed too.
CREATE FUNCTION public.open_after_recovery(required pg_lsn) RETURNS pg_lsn
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    reached pg_lsn := pg_last_wal_replay_lsn();
BEGIN
    IF required IS NULL OR reached IS NULL OR reached <= required THEN
        RAISE EXCEPTION 'replay at % has not passed the witnessed commit at %', reached, required;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_stat_replication WHERE sync_state = 'sync') THEN
        RAISE EXCEPTION 'no synchronous witness is connected';
    END IF;
    UPDATE serving SET timeline = wal_timeline(), required = open_after_recovery.required,
        replayed = reached, accept_from = NULL;
    RETURN reached;
END
$$;

-- Operator: accept that the restore misses commits. Drop every payload and copy, then
-- refuse IDs whose attempt time could belong to a forgotten acceptance. An ID can be
-- accepted up to five minutes before its attempt time, so the cutoff is five minutes
-- after the restored service time.
CREATE FUNCTION public.open_after_loss(restored_at timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    dropped integer;
BEGIN
    IF NOT EXISTS (SELECT FROM pg_stat_replication WHERE sync_state = 'sync') THEN
        RAISE EXCEPTION 'no synchronous witness is connected';
    END IF;
    dropped := reopen_after_restore(restored_at);
    UPDATE serving SET timeline = wal_timeline(), required = NULL,
        replayed = pg_last_wal_replay_lsn(), accept_from = service_now() + interval '5 minutes';
    RETURN dropped;
END
$$;

-- An insert skipped here makes submit() return false, so the client needs a new ID.
CREATE FUNCTION public.refuse_forgotten() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF EXISTS (SELECT FROM serving WHERE attempted(NEW.id) < accept_from) THEN
        RETURN NULL;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER refuse_forgotten BEFORE INSERT ON messages
FOR EACH ROW EXECUTE FUNCTION refuse_forgotten();
