-- Isolated expiry exercise. The operator supplies the service clock and previously
-- authenticated installations. Device roles stand in for authenticated sessions with
-- trusted bindings. Envelopes are synthetic bytes standing in for ciphertext.
CREATE ROLE clients NOLOGIN;
CREATE ROLE a_phone LOGIN IN ROLE clients;
CREATE ROLE a_web LOGIN IN ROLE clients;
CREATE ROLE b_phone LOGIN IN ROLE clients;
CREATE ROLE b_web LOGIN IN ROLE clients;
CREATE ROLE c_phone LOGIN IN ROLE clients;
CREATE ROLE c_web LOGIN IN ROLE clients;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SET search_path = pg_catalog, public, pg_temp;

-- Policy, in hours so that daylight saving time cannot change a deadline:
--   168  unread limit from service acceptance
--    24  lifetime after the earliest valid read, and the automatic retry window
--   192  longest local window (a read just before 168 keeps 24 more hours)
--   5 minutes of tolerated clock skew.
CREATE FUNCTION public.t(hours numeric) RETURNS timestamptz LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT timestamptz '2027-01-04 00:00:00+00' + hours * interval '1 hour';
$$;

CREATE FUNCTION public.hours(ts timestamptz) RETURNS float8 LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT extract(epoch FROM ts - t(0))::float8 / 3600;
$$;

-- The operator sets `now`. Service time is the latest value ever set, so a clock
-- stepped back cannot reopen access, undo a purge or reopen an acceptance window.
-- `latest - now` shows how far the operator clock lags after a backward step.
CREATE TABLE public.clock (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    now timestamptz NOT NULL,
    latest timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE FUNCTION public.hold_latest() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    NEW.latest := greatest(NEW.now, CASE WHEN TG_OP = 'UPDATE' THEN OLD.latest END);
    RETURN NEW;
END
$$;
CREATE TRIGGER monotonic BEFORE INSERT OR UPDATE ON clock FOR EACH ROW EXECUTE FUNCTION hold_latest();
INSERT INTO clock (now) VALUES (t(0));

-- Retry window options for the owner. 'current' is the agreed rule. 'client-cutoff'
-- changes only the client. 'service-window' accepts an ID until 24 hours 5 minutes
-- after its attempt time and keeps a retry proof so that a retry after the earliest
-- clear is acknowledged instead of refused.
CREATE TABLE public.retry_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    choice text NOT NULL DEFAULT 'current'
        CHECK (choice IN ('current', 'client-cutoff', 'service-window'))
);
INSERT INTO retry_policy DEFAULT VALUES;

CREATE TABLE public.accounts (
    person text PRIMARY KEY,
    receipts boolean NOT NULL DEFAULT true,
    receipts_changed timestamptz
);
INSERT INTO accounts (person) VALUES ('a'), ('b'), ('c');

CREATE TABLE public.installations (
    device name PRIMARY KEY,
    person text NOT NULL REFERENCES accounts,
    state text NOT NULL CHECK (state IN ('pending', 'active', 'retired'))
);
INSERT INTO installations VALUES
    ('a_phone', 'a', 'active'),
    ('a_web', 'a', 'active'),
    ('b_phone', 'b', 'active'),
    ('b_web', 'b', 'pending'),
    ('c_phone', 'c', 'active'),
    ('c_web', 'c', 'pending');

CREATE TABLE public.threads (
    id text PRIMARY KEY,
    first text NOT NULL REFERENCES accounts,
    second text NOT NULL REFERENCES accounts,
    CHECK (first < second)
);
INSERT INTO threads VALUES ('ab', 'a', 'b'), ('ac', 'a', 'c');

-- While a payload exists the row holds the sender, indicator and envelope. A read-based
-- deadline is the earliest read plus 24 hours, so no separate read time is stored.
-- Clearing ends service access for good and leaves only the ID, thread, acceptance time,
-- deadline, whether a read set it and the cleared flag, until no installation can hold a
-- copy (acceptance plus 192 hours).
CREATE TABLE public.messages (
    id uuid PRIMARY KEY,
    thread text NOT NULL REFERENCES threads,
    accepted timestamptz NOT NULL,
    deadline timestamptz NOT NULL,
    read_based boolean NOT NULL DEFAULT false,
    cleared boolean NOT NULL DEFAULT false,
    sender text REFERENCES accounts,
    receipt boolean,
    envelope bytea,
    CHECK ((envelope IS NULL) = cleared AND (sender IS NULL) = cleared),
    CHECK (NOT cleared OR receipt IS NULL)
);
-- Only under 'service-window': who sent an ID and a digest of its envelope, until the
-- acceptance window ends. A retry after the earliest clear is acknowledged from this
-- record instead of being refused, so the client never asks to send it again.
CREATE TABLE public.retry_proofs (
    message uuid PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
    sender text NOT NULL REFERENCES accounts,
    digest bytea NOT NULL,
    until timestamptz NOT NULL
);
CREATE TABLE public.copies (
    message uuid REFERENCES messages ON DELETE CASCADE,
    device name REFERENCES installations,
    fetched timestamptz,
    PRIMARY KEY (message, device)
);

CREATE FUNCTION public.service_now() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT latest FROM clock;
$$;

CREATE FUNCTION public.retry_cutoff() RETURNS interval LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT CASE WHEN choice = 'service-window' THEN interval '24 hours 5 minutes'
        ELSE interval '24 hours' - interval '5 minutes' END FROM retry_policy;
$$;

-- The account of the calling installation, if it is active. Only fresh statement
-- snapshots are supported by this service model.
CREATE FUNCTION public.caller() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT person FROM installations
    WHERE device = session_user AND state = 'active'
        AND current_setting('transaction_isolation') = 'read committed';
$$;

-- A version 7 UUID carries the millisecond time of the original send attempt.
CREATE FUNCTION public.attempted(message_id uuid) RETURNS timestamptz LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT CASE WHEN substr(message_id::text, 15, 1) = '7' THEN to_timestamp(
        ('x' || lpad(substr(replace(message_id::text, '-', ''), 1, 12), 16, '0'))::bit(64)::bigint
        / 1000.0) END;
$$;

CREATE FUNCTION public.submit(message_id uuid, thread_id text, payload bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    author text := caller();
    sent timestamptz := attempted(message_id);
    now_ts timestamptz := service_now();
BEGIN
    -- Acceptance ends 5 minutes before 24 hours after the attempt. Any copy lives at least
    -- 24 hours after acceptance, so a retry or replay can never arrive after a purge.
    IF author IS NULL OR payload IS NULL OR sent IS NULL
        OR NOT EXISTS (SELECT FROM threads WHERE id = thread_id AND author IN (first, second))
        OR now_ts < sent - interval '5 minutes'
        OR now_ts >= sent + retry_cutoff() THEN
        RETURN false;
    END IF;
    INSERT INTO messages (id, thread, accepted, deadline, sender, envelope)
    VALUES (message_id, thread_id, now_ts, now_ts + interval '168 hours', author, payload)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        -- Acknowledge a retry of identical bytes without replacing the stored envelope.
        RETURN EXISTS (SELECT FROM messages WHERE id = message_id AND thread = thread_id
            AND sender = author AND envelope = payload AND NOT cleared AND now_ts < deadline)
            OR EXISTS (SELECT FROM retry_proofs p JOIN messages m ON m.id = p.message
                WHERE p.message = message_id AND m.thread = thread_id AND p.sender = author
                AND p.digest = sha256(payload) AND now_ts < p.until);
    END IF;
    IF retry_cutoff() > interval '24 hours' - interval '5 minutes' THEN
        INSERT INTO retry_proofs VALUES (message_id, author, sha256(payload), sent + retry_cutoff());
    END IF;
    INSERT INTO copies (message, device)
    SELECT message_id, i.device FROM installations i JOIN threads th ON i.person IN (th.first, th.second)
    WHERE th.id = thread_id AND i.state = 'active';
    RETURN true;
END
$$;

-- Ends service access to rows whose deadline has passed, for good. Drops the payload,
-- sender and indicator, and the copies that cannot support a later read report: unfetched
-- copies, the sender's copies and every copy once a read-based deadline has passed. A
-- recipient installation's first fetch time stays until the record is deleted while the
-- deadline is still the unread limit, so that an offline read before that limit can still
-- be reported. Callers hold the row locks. Clients cannot call this.
CREATE FUNCTION public.clear(through timestamptz, target uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    changed integer;
BEGIN
    DELETE FROM copies c USING messages m, installations i
    WHERE m.id = c.message AND i.device = c.device AND m.deadline <= through
        AND (target IS NULL OR m.id = target)
        AND (m.read_based OR c.fetched IS NULL OR i.person = m.sender);
    UPDATE messages SET cleared = true, sender = NULL, receipt = NULL, envelope = NULL
    WHERE deadline <= through AND NOT cleared AND (target IS NULL OR id = target);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed;
END
$$;

-- Background delivery. Fetching never counts as a read.
CREATE FUNCTION public.inbox()
RETURNS TABLE (id uuid, accepted timestamptz, deadline timestamptz, read_based boolean,
    envelope bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    now_ts timestamptz := service_now();
BEGIN
    IF caller() IS NULL THEN RETURN; END IF;
    RETURN QUERY
    UPDATE copies c SET fetched = coalesce(c.fetched, now_ts)
    FROM messages m
    WHERE c.device = session_user AND m.id = c.message AND NOT m.cleared AND now_ts < m.deadline
    RETURNING m.id, m.accepted, m.deadline, m.read_based, m.envelope;
END
$$;

-- The client reports when the message was first visible in the active conversation.
-- A report can arrive after service access ended, while the record remains. It then
-- conveys only expiry: it can move the shared deadline but never restores access, copies
-- or an indicator.
CREATE FUNCTION public.report_read(message_id uuid, seen timestamptz, surface text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    reader text := caller();
    m messages;
    received timestamptz;
    now_ts timestamptz;
    late boolean;
    visible boolean;
BEGIN
    IF reader IS NULL OR seen IS NULL THEN RETURN 'denied'; END IF;
    -- One message row orders concurrent reads with purges.
    SELECT * INTO m FROM messages WHERE id = message_id FOR UPDATE;
    now_ts := service_now();
    IF m.id IS NULL OR NOT EXISTS (
        SELECT FROM threads WHERE id = m.thread AND reader IN (first, second)
    ) THEN RETURN 'denied'; END IF;
    -- Service access ends at the deadline whether or not a purge has run.
    late := m.cleared OR now_ts >= m.deadline;
    SELECT fetched INTO received FROM copies WHERE message = message_id AND device = session_user;
    IF NOT FOUND THEN RETURN CASE WHEN late THEN 'expired' ELSE 'denied' END; END IF;
    -- After a read-based deadline nobody can hold a copy. After the unread limit only a
    -- recipient installation that fetched its copy can report an earlier read.
    IF late AND (m.read_based AND now_ts >= m.deadline OR m.sender = reader OR received IS NULL)
    THEN
        RETURN 'expired';
    END IF;
    -- The sender's installations, previews, notifications and imports never start the clock.
    IF m.sender = reader OR surface IS DISTINCT FROM 'thread' THEN RETURN 'ignored'; END IF;
    IF seen > now_ts + interval '5 minutes' THEN RETURN 'future'; END IF;
    seen := least(seen, now_ts);
    IF received IS NULL OR seen < received THEN RETURN 'unseen'; END IF;
    IF late AND seen >= m.accepted + interval '168 hours' THEN RETURN 'expired'; END IF;
    IF m.read_based AND m.deadline - interval '24 hours' <= seen THEN RETURN 'kept'; END IF;
    -- Make the end of access permanent before the deadline can move later.
    IF late THEN PERFORM clear(now_ts, message_id); END IF;
    -- Show the indicator only if receipts were on continuously from before the read until
    -- now. The margin covers the tolerated device clock skew. Ties stay hidden.
    SELECT receipts AND (receipts_changed IS NULL OR receipts_changed + interval '5 minutes' < seen)
    INTO visible FROM accounts WHERE person = reader;
    UPDATE messages SET deadline = seen + interval '24 hours', read_based = true,
        receipt = CASE WHEN NOT late THEN coalesce(receipt, true) AND visible END
    WHERE id = message_id;
    -- A report that arrives after its own deadline conveys only expiry.
    IF seen + interval '24 hours' <= now_ts THEN PERFORM clear(now_ts, message_id); END IF;
    RETURN 'recorded';
END
$$;

-- Deadlines, including those of cleared rows, for IDs a client already holds. A cleared
-- row tells clients without their own eligible read not to extend a local deadline.
CREATE FUNCTION public.sync(ids uuid[])
RETURNS TABLE (id uuid, deadline timestamptz, read_based boolean, cleared boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT m.id, m.deadline, m.read_based, m.cleared FROM messages m JOIN threads th ON th.id = m.thread
    WHERE m.id = ANY(ids) AND caller() IN (th.first, th.second) ORDER BY m.id;
$$;

-- What the sender's installations can display for their own unexpired messages.
CREATE FUNCTION public.status() RETURNS TABLE (id uuid, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT id, CASE WHEN receipt THEN 'read' ELSE 'sent' END FROM messages
    WHERE sender = caller() AND NOT cleared AND service_now() < deadline ORDER BY id;
$$;

CREATE FUNCTION public.set_receipts(visible boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    UPDATE accounts SET receipts = visible, receipts_changed = service_now()
    WHERE person = caller() AND receipts <> visible;
    RETURN caller() IS NOT NULL;
END
$$;

-- Operator: activate an approved installation and queue only unexpired history. The
-- copies keep their existing deadlines and arrive unfetched.
CREATE FUNCTION public.link(new_device name) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    queued integer;
BEGIN
    UPDATE installations SET state = 'active' WHERE device = new_device AND state = 'pending';
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO copies (message, device)
    SELECT m.id, new_device FROM messages m JOIN threads th ON th.id = m.thread
    JOIN installations i ON i.device = new_device AND i.person IN (th.first, th.second)
    WHERE NOT m.cleared AND service_now() < m.deadline;
    GET DIAGNOSTICS queued = ROW_COUNT;
    RETURN queued;
END
$$;

-- Operator: physical deletion. Access already ends at the deadline without this job.
CREATE FUNCTION public.purge(OUT payloads integer, OUT records integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_ts timestamptz := service_now();
BEGIN
    PERFORM FROM messages WHERE deadline <= now_ts ORDER BY id FOR UPDATE;
    payloads := clear(now_ts);
    DELETE FROM retry_proofs WHERE until <= now_ts;
    DELETE FROM messages WHERE accepted + interval '192 hours' <= now_ts;
    GET DIAGNOSTICS records = ROW_COUNT;
END
$$;

-- Operator: a snapshot cannot know about reads, purges or removals after it was taken.
-- Reopen it with every row cleared and no copies, so nothing in it can be linked, fetched
-- or read again. Remaining deadlines can only shorten.
CREATE FUNCTION public.reopen_after_restore(restored_at timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    dropped integer;
BEGIN
    UPDATE clock SET now = greatest(now, restored_at);
    DELETE FROM copies;
    UPDATE messages SET cleared = true, sender = NULL, receipt = NULL, envelope = NULL
    WHERE NOT cleared;
    GET DIAGNOSTICS dropped = ROW_COUNT;
    PERFORM purge();
    RETURN dropped;
END
$$;

GRANT EXECUTE ON FUNCTION t(numeric), hours(timestamptz), service_now(), submit(uuid,text,bytea), inbox(),
    report_read(uuid,timestamptz,text), sync(uuid[]), status(), set_receipts(boolean) TO clients;
