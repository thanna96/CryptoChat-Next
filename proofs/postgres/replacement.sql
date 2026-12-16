-- Single-installation replacement for #18. Two fictional accounts, a and b, share one
-- verified conversation. Each account has at most one active installation. The operator
-- stands in for an authenticated service: it supplies logical time, the outcome of an
-- email-code sign-in and the outcome of an identity comparison. Each installation is a
-- login role that acts only through the client functions. Message IDs stand in for
-- encrypted envelopes. Role names stand in for authenticated identity and device type.
CREATE ROLE clients NOLOGIN;
CREATE ROLE a_phone LOGIN IN ROLE clients;
CREATE ROLE a_web LOGIN IN ROLE clients;
CREATE ROLE a_web2 LOGIN IN ROLE clients;
CREATE ROLE a_phone2 LOGIN IN ROLE clients;
CREATE ROLE a_phone3 LOGIN IN ROLE clients;
CREATE ROLE b_web LOGIN IN ROLE clients;
CREATE ROLE b_phone LOGIN IN ROLE clients;
CREATE ROLE b_phone2 LOGIN IN ROLE clients;
CREATE ROLE b_web2 LOGIN IN ROLE clients;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SET search_path = pg_catalog, public, pg_temp;

-- One locked row orders every sign-in, confirmation, cancellation, send, fetch and receipt.
CREATE TABLE public.service (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    tick integer NOT NULL
);
INSERT INTO service VALUES (true, 0);

CREATE TABLE public.accounts (account text PRIMARY KEY CHECK (account IN ('a', 'b')));
INSERT INTO accounts VALUES ('a'), ('b');

-- An installation is pending after a sign-in, active once a confirmation enables it and
-- retired or cancelled for good. The generation counts the account's identities.
CREATE TABLE public.installations (
    device name PRIMARY KEY,
    account text NOT NULL REFERENCES accounts,
    platform text NOT NULL CHECK (platform IN ('phone', 'web')),
    state text NOT NULL CHECK (state IN ('pending', 'active', 'retired', 'cancelled')),
    generation integer CHECK (generation > 0),
    -- Access opens only after the client has read the committed outcome.
    reconciled boolean NOT NULL DEFAULT false,
    UNIQUE (account, generation),
    CHECK ((state IN ('active', 'retired')) = (generation IS NOT NULL)),
    CHECK (NOT reconciled OR state IN ('active', 'retired'))
);
-- The rule itself: never two active installations for one account in any committed state.
-- The index is not deferrable, so the old installation must retire before the new one starts.
CREATE UNIQUE INDEX one_active_installation ON installations (account) WHERE state = 'active';

CREATE TABLE public.requests (
    request text PRIMARY KEY,
    account text NOT NULL REFERENCES accounts,
    candidate name NOT NULL UNIQUE REFERENCES installations,
    -- The exact installation and generation shown in the reset explanation.
    retires name REFERENCES installations,
    prior_generation integer NOT NULL CHECK (prior_generation >= 0),
    created integer NOT NULL,
    expires integer NOT NULL,
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'replaced', 'cancelled', 'superseded', 'expired')),
    enabled_generation integer,
    CHECK ((state = 'replaced') = (enabled_generation IS NOT NULL)),
    CHECK (enabled_generation = prior_generation + 1)
);
-- At most one request can win against the same prior state.
CREATE UNIQUE INDEX one_winner ON requests (account, prior_generation) WHERE state = 'replaced';

CREATE TABLE public.envelopes (
    id text PRIMARY KEY,
    sender name NOT NULL REFERENCES installations,
    recipient name NOT NULL REFERENCES installations,
    state text NOT NULL CHECK (state IN ('queued', 'delivered', 'read', 'held', 'resent')),
    accepted integer NOT NULL,
    -- A fresh envelope that replaces a held one after explicit confirmation.
    replaces text UNIQUE REFERENCES envelopes
);

-- Operator-recorded outcomes of a QR or matching-code comparison, per installation identity.
CREATE TABLE public.verifications (
    verifier name REFERENCES installations,
    subject name REFERENCES installations,
    PRIMARY KEY (verifier, subject)
);
CREATE TABLE public.subscribers (device name PRIMARY KEY REFERENCES installations);
-- Test-only fault point, set by the operator.
CREATE TABLE public.faults (point text PRIMARY KEY);
CREATE TABLE public.trace (
    seq bigserial PRIMARY KEY,
    tick integer NOT NULL,
    account text NOT NULL,
    generation integer NOT NULL,
    event text NOT NULL
);

-- Transitions are one-way at the schema level, for the operator as well as the functions.
CREATE FUNCTION public.installation_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE'
        OR (NEW.device, NEW.account, NEW.platform) IS DISTINCT FROM (OLD.device, OLD.account, OLD.platform)
        OR (OLD.generation IS NOT NULL AND NEW.generation IS DISTINCT FROM OLD.generation)
        OR (OLD.reconciled AND NOT NEW.reconciled)
        OR (OLD.state IN ('retired', 'cancelled') AND NEW IS DISTINCT FROM OLD)
        OR (OLD.state, NEW.state) NOT IN (('pending', 'pending'), ('pending', 'active'),
            ('pending', 'cancelled'), ('active', 'active'), ('active', 'retired'),
            ('retired', 'retired'), ('cancelled', 'cancelled'))
    THEN
        RAISE EXCEPTION 'installation % cannot change from %', OLD.device, OLD.state;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER installation_guard BEFORE UPDATE OR DELETE ON installations
FOR EACH ROW EXECUTE FUNCTION installation_guard();

CREATE FUNCTION public.request_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE' OR OLD.state <> 'pending'
        OR (NEW.request, NEW.account, NEW.candidate, NEW.retires, NEW.prior_generation,
            NEW.created, NEW.expires) IS DISTINCT FROM (OLD.request, OLD.account,
            OLD.candidate, OLD.retires, OLD.prior_generation, OLD.created, OLD.expires)
    THEN
        RAISE EXCEPTION 'request % is final or immutable', OLD.request;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER request_guard BEFORE UPDATE OR DELETE ON requests
FOR EACH ROW EXECUTE FUNCTION request_guard();

-- An envelope is never re-addressed, and a held envelope is never delivered.
CREATE FUNCTION public.envelope_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE'
        OR (NEW.id, NEW.sender, NEW.recipient, NEW.accepted, NEW.replaces)
            IS DISTINCT FROM (OLD.id, OLD.sender, OLD.recipient, OLD.accepted, OLD.replaces)
        OR (OLD.state, NEW.state) NOT IN (('queued', 'queued'), ('queued', 'delivered'),
            ('queued', 'held'), ('delivered', 'delivered'), ('delivered', 'read'),
            ('read', 'read'), ('held', 'held'), ('held', 'resent'), ('resent', 'resent'))
    THEN
        RAISE EXCEPTION 'envelope % cannot change from %', OLD.id, OLD.state;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER envelope_guard BEFORE UPDATE OR DELETE ON envelopes
FOR EACH ROW EXECUTE FUNCTION envelope_guard();

-- Internal helpers. Client roles cannot execute them.
CREATE FUNCTION public.serialize() RETURNS integer LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer;
BEGIN
    SELECT tick INTO now_tick FROM service FOR UPDATE;
    RETURN now_tick;
END
$$;

CREATE FUNCTION public.generation_of(acct text) RETURNS integer LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT coalesce(max(generation), 0) FROM installations WHERE account = acct;
$$;

CREATE FUNCTION public.current_of(acct text) RETURNS name LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT device FROM installations WHERE account = acct AND state = 'active';
$$;

-- The caller's installation if it may act now, otherwise NULL. Only short read-committed
-- statements are supported, so each check sees the latest committed state.
CREATE FUNCTION public.usable() RETURNS name LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT device FROM installations
    WHERE device = session_user AND state = 'active' AND reconciled
        AND current_setting('transaction_isolation') = 'read committed';
$$;

CREATE FUNCTION public.peer_of(installation name) RETURNS name LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT peer.device FROM installations self
    JOIN installations peer ON peer.account <> self.account AND peer.state = 'active'
    WHERE self.device = installation;
$$;

CREATE FUNCTION public.mutual(x name, y name) RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT count(*) = 2 FROM verifications
    WHERE (verifier, subject) IN ((x, y), (y, x));
$$;

CREATE FUNCTION public.account_of(installation name) RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT account FROM installations WHERE device = installation;
$$;

CREATE FUNCTION public.record(acct text, event text) RETURNS void LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp AS $$
    INSERT INTO trace (tick, account, generation, event)
    SELECT tick, acct, generation_of(acct), event FROM service;
$$;

-- Retiring ends every grant, subscription and trust record of the old identity and holds
-- undelivered envelopes in both directions. Delivered copies cannot be recalled.
CREATE FUNCTION public.retire(old name) RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    held text;
BEGIN
    UPDATE installations SET state = 'retired' WHERE device = old AND state = 'active';
    IF NOT FOUND THEN RAISE EXCEPTION 'installation % is not active', old; END IF;
    DELETE FROM subscribers WHERE device = old;
    DELETE FROM verifications WHERE old IN (verifier, subject);
    WITH h AS (
        UPDATE envelopes SET state = 'held' WHERE state = 'queued' AND old IN (sender, recipient)
        RETURNING id
    ) SELECT string_agg(id, ' ' ORDER BY id) INTO held FROM h;
    IF held IS NOT NULL THEN
        PERFORM record(account_of(old), format('held %s: undelivered to or from %s', held, old));
    END IF;
END
$$;

-- Ends every other pending request of the account. Neither the request nor its candidate
-- installation can ever become active afterwards.
CREATE FUNCTION public.supersede(acct text, kept text) RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    r requests;
BEGIN
    FOR r IN SELECT * FROM requests
        WHERE account = acct AND state = 'pending' AND request IS DISTINCT FROM kept
        ORDER BY request
    LOOP
        UPDATE requests SET state = 'superseded' WHERE request = r.request;
        UPDATE installations SET state = 'cancelled' WHERE device = r.candidate;
        PERFORM record(acct, format('%s superseded; %s cancelled', r.request, r.candidate));
    END LOOP;
END
$$;

CREATE FUNCTION public.expire_request(request_id text) RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    r requests;
BEGIN
    UPDATE requests SET state = 'expired' WHERE request = request_id AND state = 'pending'
    RETURNING * INTO r;
    UPDATE installations SET state = 'cancelled' WHERE device = r.candidate;
    PERFORM record(r.account, format('%s expired; %s cancelled', request_id, r.candidate));
END
$$;

-- Operator: the outcome of a successful email-code sign-in on another installation.
-- It only creates a pending request naming the exact current installation and generation.
CREATE FUNCTION public.sign_in(request_id text, acct text, candidate name, kind text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    previous name := current_of(acct);
    prior integer := generation_of(acct);
BEGIN
    IF EXISTS (SELECT FROM installations WHERE device = candidate) THEN
        RETURN 'refused';
    END IF;
    INSERT INTO installations (device, account, platform, state)
    VALUES (candidate, acct, kind, 'pending');
    INSERT INTO requests (request, account, candidate, retires, prior_generation, created, expires)
    VALUES (request_id, acct, candidate, previous, prior, now_tick, now_tick + 15);
    PERFORM record(acct, format('sign-in %s: %s %s pending; current %s unchanged',
        request_id, kind, candidate, coalesce(previous || '@' || prior, 'none')));
    RETURN 'pending';
END
$$;

-- Operator: the outcome of a comparison by the verifier of the subject's current identity.
CREATE FUNCTION public.verify(verifier name, subject name) RETURNS boolean LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM serialize();
    IF NOT EXISTS (
        SELECT FROM installations v JOIN installations s ON v.account <> s.account
        WHERE v.device = verifier AND s.device = subject AND v.state = 'active'
            AND s.state = 'active' AND v.reconciled AND s.reconciled
    ) THEN RETURN false; END IF;
    INSERT INTO verifications VALUES (verifier, subject) ON CONFLICT DO NOTHING;
    PERFORM record(account_of(verifier), format('%s verified %s', verifier, subject));
    RETURN true;
END
$$;

-- Candidate: confirm the reset, naming the exact installation and generation it retires.
CREATE FUNCTION public.confirm(request_id text, retiring name, retiring_generation integer,
    reset_acknowledged boolean) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    r requests;
    previous name;
    prior integer;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN RETURN 'denied'; END IF;
    SELECT * INTO r FROM requests WHERE request = request_id;
    IF NOT FOUND THEN RETURN 'unknown'; END IF;
    IF r.candidate <> session_user THEN RETURN 'substituted'; END IF;
    IF r.state = 'replaced' THEN
        -- An identical retry learns the original outcome. Nothing changes.
        IF retiring IS NOT DISTINCT FROM r.retires AND retiring_generation = r.prior_generation
            AND reset_acknowledged THEN
            RETURN 'replaced ' || r.enabled_generation;
        END IF;
        RETURN 'replayed';
    END IF;
    IF r.state <> 'pending' THEN RETURN r.state; END IF;
    IF now_tick >= r.expires THEN
        PERFORM expire_request(request_id);
        RETURN 'expired';
    END IF;
    IF reset_acknowledged IS NOT TRUE THEN RETURN 'unacknowledged'; END IF;
    IF retiring IS DISTINCT FROM r.retires THEN RETURN 'substituted'; END IF;
    IF retiring_generation IS DISTINCT FROM r.prior_generation THEN RETURN 'stale'; END IF;
    previous := current_of(r.account);
    prior := generation_of(r.account);
    IF previous IS DISTINCT FROM r.retires OR prior <> r.prior_generation THEN
        PERFORM supersede(r.account, NULL);
        RETURN 'superseded';
    END IF;
    -- Retire first. The schema refuses a second active installation.
    IF previous IS NOT NULL THEN PERFORM retire(previous); END IF;
    IF EXISTS (SELECT FROM faults WHERE point = 'after-retire') THEN
        RAISE EXCEPTION 'injected fault after retiring %', previous;
    END IF;
    UPDATE installations SET state = 'active', generation = prior + 1 WHERE device = r.candidate;
    UPDATE requests SET state = 'replaced', enabled_generation = prior + 1
    WHERE request = request_id;
    PERFORM record(r.account, format('confirm %s: retire %s, enable %s@%s; history and trust reset',
        request_id, coalesce(previous || '@' || prior, 'none'), r.candidate, prior + 1));
    PERFORM supersede(r.account, request_id);
    RETURN 'replaced ' || (prior + 1);
END
$$;

-- Candidate or current installation: abandon a pending request.
CREATE FUNCTION public.cancel(request_id text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    r requests;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN RETURN 'denied'; END IF;
    SELECT * INTO r FROM requests WHERE request = request_id;
    IF NOT FOUND OR NOT (session_user = r.candidate
        OR (session_user = current_of(r.account) AND usable() IS NOT NULL)) THEN
        RETURN 'unknown';
    END IF;
    IF r.state = 'replaced' THEN RETURN 'replaced ' || r.enabled_generation; END IF;
    IF r.state <> 'pending' THEN RETURN r.state; END IF;
    IF now_tick >= r.expires THEN
        PERFORM expire_request(request_id);
        RETURN 'expired';
    END IF;
    UPDATE requests SET state = 'cancelled' WHERE request = request_id;
    UPDATE installations SET state = 'cancelled' WHERE device = r.candidate;
    PERFORM record(r.account, format('cancel %s by %s: %s cancelled; current unchanged',
        request_id, session_user, r.candidate));
    RETURN 'cancelled';
END
$$;

-- Candidate: learn the committed outcome. A replaced candidate gains access only here.
CREATE FUNCTION public.outcome(request_id text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    r requests;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN RETURN 'denied'; END IF;
    SELECT * INTO r FROM requests WHERE request = request_id;
    IF NOT FOUND OR r.candidate <> session_user THEN RETURN 'unknown'; END IF;
    IF r.state = 'pending' AND now_tick >= r.expires THEN
        PERFORM expire_request(request_id);
        RETURN 'expired';
    END IF;
    IF r.state <> 'replaced' THEN RETURN r.state; END IF;
    UPDATE installations SET reconciled = true
    WHERE device = session_user AND state = 'active' AND NOT reconciled;
    IF FOUND THEN
        PERFORM record(r.account, format('%s learned outcome of %s; access opens',
            session_user, request_id));
    END IF;
    RETURN 'replaced ' || r.enabled_generation;
END
$$;

CREATE FUNCTION public.whoami() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT coalesce((
        SELECT state || coalesce(' ' || generation, '')
            || CASE WHEN state = 'active' AND NOT reconciled THEN ' unreconciled' ELSE '' END
        FROM installations WHERE device = session_user), 'unknown');
$$;

-- Current installation: pending sign-ins elsewhere, so the person can cancel them.
CREATE FUNCTION public.notices() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    self name := usable();
BEGIN
    IF self IS NULL THEN RETURN 'denied'; END IF;
    RETURN coalesce((SELECT string_agg(request, ' ' ORDER BY request) FROM requests
        WHERE account = account_of(self) AND state = 'pending' AND now_tick < expires), '');
END
$$;

-- Key grants: the peer identity this installation may encrypt for.
CREATE FUNCTION public.grants() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
    peer name;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    peer := peer_of(self);
    IF peer IS NOT NULL AND mutual(self, peer) THEN RETURN peer; END IF;
    RETURN '';
END
$$;

CREATE FUNCTION public.send(message_id text, recipient name) RETURNS text LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    self name := usable();
BEGIN
    IF self IS NULL THEN RETURN 'denied'; END IF;
    IF recipient IS DISTINCT FROM peer_of(self) OR NOT mutual(self, recipient) THEN
        RETURN 'unverified';
    END IF;
    INSERT INTO envelopes (id, sender, recipient, state, accepted)
    VALUES (message_id, self, recipient, 'queued', now_tick) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN CASE WHEN EXISTS (SELECT FROM envelopes e WHERE e.id = message_id
            AND e.sender = self AND e.recipient = send.recipient) THEN 'accepted' ELSE 'denied' END;
    END IF;
    PERFORM record(account_of(self), format('send %s: %s to %s', message_id, self, recipient));
    RETURN 'accepted';
END
$$;

-- A held envelope is never forwarded. The sender may send fresh content to the new
-- identity only after mutual verification and an explicit confirmation.
CREATE FUNCTION public.resend(held_id text, message_id text, recipient name, confirmed boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer := serialize();
    self name := usable();
BEGIN
    IF self IS NULL OR NOT EXISTS (
        SELECT FROM envelopes WHERE id = held_id AND sender = self AND state = 'held'
    ) THEN RETURN 'denied'; END IF;
    IF confirmed IS NOT TRUE THEN RETURN 'unconfirmed'; END IF;
    IF recipient IS DISTINCT FROM peer_of(self) OR NOT mutual(self, recipient) THEN
        RETURN 'unverified';
    END IF;
    INSERT INTO envelopes (id, sender, recipient, state, accepted, replaces)
    VALUES (message_id, self, recipient, 'queued', now_tick, held_id) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 'denied'; END IF;
    UPDATE envelopes SET state = 'resent' WHERE id = held_id;
    PERFORM record(account_of(self), format('confirmed fresh send %s to %s for held %s',
        message_id, recipient, held_id));
    RETURN 'accepted';
END
$$;

CREATE FUNCTION public.inbox() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
    delivered text;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    WITH d AS (
        UPDATE envelopes SET state = 'delivered' WHERE recipient = self AND state = 'queued'
        RETURNING id
    ) SELECT string_agg(id, ' ' ORDER BY id) INTO delivered FROM d;
    IF delivered IS NOT NULL THEN
        PERFORM record(account_of(self), format('%s fetched %s', self, delivered));
    END IF;
    RETURN coalesce((SELECT string_agg(id, ' ' ORDER BY id) FROM envelopes
        WHERE recipient = self AND state IN ('delivered', 'read')), '');
END
$$;

CREATE FUNCTION public.receipt(message_id text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    UPDATE envelopes SET state = 'read'
    WHERE id = message_id AND recipient = self AND state = 'delivered';
    IF FOUND THEN
        PERFORM record(account_of(self), format('%s read %s', self, message_id));
        RETURN 'recorded';
    END IF;
    IF EXISTS (SELECT FROM envelopes WHERE id = message_id AND recipient = self AND state = 'read')
    THEN RETURN 'recorded'; END IF;
    RETURN 'denied';
END
$$;

CREATE FUNCTION public.subscribe() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    INSERT INTO subscribers VALUES (self) ON CONFLICT DO NOTHING;
    RETURN 'subscribed';
END
$$;

-- A live update stands in for a push or socket event: queued IDs for a subscribed installation.
CREATE FUNCTION public.updates() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL OR NOT EXISTS (SELECT FROM subscribers WHERE device = self) THEN
        RETURN 'denied';
    END IF;
    RETURN coalesce((SELECT string_agg(id, ' ' ORDER BY id) FROM envelopes
        WHERE recipient = self AND state = 'queued'), '');
END
$$;

CREATE FUNCTION public.outbox() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    RETURN coalesce((SELECT string_agg(id || ':' || state, ' ' ORDER BY id) FROM envelopes
        WHERE sender = self), '');
END
$$;

-- The current installation signs out or is deleted. The account then has none.
CREATE FUNCTION public.remove_self() RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    self name;
    acct text;
BEGIN
    PERFORM serialize();
    self := usable();
    IF self IS NULL THEN RETURN 'denied'; END IF;
    acct := account_of(self);
    PERFORM retire(self);
    PERFORM record(acct, format('%s removed itself; no active installation', self));
    PERFORM supersede(acct, NULL);
    RETURN 'removed';
END
$$;

GRANT EXECUTE ON FUNCTION confirm(text, name, integer, boolean), cancel(text), outcome(text),
    whoami(), notices(), grants(), send(text, name), resend(text, text, name, boolean), inbox(),
    receipt(text), subscribe(), updates(), outbox(), remove_self() TO clients;

-- Starting point: a on a phone, b in a browser profile, mutually verified.
INSERT INTO installations VALUES
    ('a_phone', 'a', 'phone', 'active', 1, true),
    ('b_web', 'b', 'web', 'active', 1, true);
INSERT INTO verifications VALUES ('a_phone', 'b_web'), ('b_web', 'a_phone');
SELECT record('a', 'a_phone@1 active, verified with b_web@1');
SELECT record('b', 'b_web@1 active, verified with a_phone@1');
