-- Isolated two-person exercise. The operator supplies the clock and the results of
-- verification. Device roles stand in for authenticated sessions with trusted bindings.
CREATE ROLE clients NOLOGIN;
CREATE ROLE a_phone LOGIN IN ROLE clients;
CREATE ROLE a_web LOGIN IN ROLE clients;
CREATE ROLE a_laptop LOGIN IN ROLE clients;
CREATE ROLE b_web LOGIN IN ROLE clients;
CREATE ROLE b_phone LOGIN IN ROLE clients;
CREATE ROLE b_new LOGIN IN ROLE clients;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
SET search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.room (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    tick integer NOT NULL,
    roster integer NOT NULL,
    verified boolean NOT NULL DEFAULT true
);
INSERT INTO room (tick, roster) VALUES (0, 1);

CREATE TABLE public.installations (
    device name PRIMARY KEY,
    person text NOT NULL CHECK (person IN ('a', 'b')),
    platform text NOT NULL CHECK (platform IN ('phone', 'web')),
    state text NOT NULL CHECK (state IN ('pending', 'active', 'retired'))
);
CREATE UNIQUE INDEX one_per_platform ON installations(person, platform) WHERE state = 'active';
INSERT INTO installations VALUES
    ('a_phone', 'a', 'phone', 'active'),
    ('a_web', 'a', 'web', 'pending'),
    ('a_laptop', 'a', 'web', 'pending'),
    ('b_web', 'b', 'web', 'active'),
    ('b_phone', 'b', 'phone', 'pending'),
    ('b_new', 'b', 'phone', 'pending');

CREATE TABLE public.requests (
    ticket text PRIMARY KEY,
    target name NOT NULL REFERENCES installations,
    approver name NOT NULL REFERENCES installations,
    expires integer NOT NULL,
    replaces name REFERENCES installations,
    used boolean NOT NULL DEFAULT false
);

-- These rows carry only synthetic IDs. They confer no access to actual keys.
CREATE TABLE public.messages (
    id text PRIMARY KEY,
    sender name NOT NULL REFERENCES installations,
    first_delivery integer
);
CREATE TABLE public.copies (
    message text REFERENCES messages ON DELETE CASCADE,
    device name REFERENCES installations,
    PRIMARY KEY(message, device)
);
CREATE TABLE public.subscribers (device name PRIMARY KEY REFERENCES installations);

CREATE FUNCTION public.active() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
    -- Only support fresh statement snapshots for this particular service model.
    SELECT current_setting('transaction_isolation') = 'read committed'
        AND EXISTS (SELECT FROM installations WHERE device = session_user AND state = 'active');
$$;

-- Retiring an installation cancels its pending copies and its database subscription.
-- This helper is deliberately inaccessible to client roles.
CREATE FUNCTION public.retire(old_device name) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    UPDATE installations SET state = 'retired' WHERE device = old_device;
    DELETE FROM subscribers WHERE device = old_device;
    DELETE FROM copies WHERE device = old_device;
    DELETE FROM requests WHERE NOT used AND (approver = old_device OR replaces = old_device);
END
$$;

CREATE FUNCTION public.approve(request_id text, requested name, replacing name DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer;
    previous name;
    target_device installations;
BEGIN
    -- Serialize roster changes with submissions in this one synthetic room.
    SELECT tick INTO now_tick FROM room FOR UPDATE;
    IF NOT active() THEN RETURN false; END IF;
    SELECT target.* INTO target_device
    FROM requests r
    JOIN installations target ON target.device = r.target
    JOIN installations sponsor ON sponsor.device = r.approver
    WHERE r.ticket = request_id AND r.target = requested AND r.approver = session_user
        AND NOT r.used AND now_tick < r.expires AND r.replaces IS NOT DISTINCT FROM replacing
        AND target.state = 'pending' AND sponsor.state = 'active'
        AND target.person = sponsor.person AND target.platform <> sponsor.platform;
    IF NOT FOUND THEN RETURN false; END IF;

    SELECT device INTO previous FROM installations
    WHERE person = target_device.person AND platform = target_device.platform AND state = 'active';
    IF previous IS DISTINCT FROM replacing THEN RETURN false; END IF;
    UPDATE requests SET used = true WHERE ticket = request_id;
    -- A losing request cannot be reinterpreted as consent to a replacement.
    DELETE FROM requests r USING installations target
    WHERE NOT r.used AND r.target = target.device AND target.person = target_device.person
        AND target.platform = target_device.platform;
    IF previous IS NOT NULL THEN PERFORM retire(previous); END IF;
    UPDATE installations SET state = 'active' WHERE device = requested;
    UPDATE room SET roster = roster + 1;
    RETURN true;
END
$$;

CREATE FUNCTION public.remove_device(old_device name) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM FROM room FOR UPDATE;
    IF NOT active() OR NOT EXISTS (
        SELECT FROM installations actor JOIN installations old ON actor.person = old.person
        WHERE actor.device = session_user AND actor.state = 'active'
            AND old.device = old_device AND old.state = 'active' AND actor.device <> old_device
    ) THEN RETURN false; END IF;
    PERFORM retire(old_device);
    UPDATE room SET roster = roster + 1;
    RETURN true;
END
$$;

CREATE FUNCTION public.submit(message_id text, expected_roster integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    version integer;
BEGIN
    SELECT roster INTO version FROM room WHERE verified FOR UPDATE;
    IF NOT FOUND OR NOT active() OR version IS DISTINCT FROM expected_roster THEN RETURN false; END IF;
    INSERT INTO messages VALUES (message_id, session_user, NULL) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN EXISTS (SELECT FROM messages WHERE id = message_id AND sender = session_user);
    END IF;
    INSERT INTO copies SELECT message_id, device FROM installations WHERE state = 'active';
    RETURN true;
END
$$;

CREATE FUNCTION public.subscribe() RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM FROM room FOR UPDATE;
    IF NOT active() THEN RETURN false; END IF;
    INSERT INTO subscribers VALUES (session_user) ON CONFLICT DO NOTHING;
    RETURN true;
END
$$;

CREATE FUNCTION public.inbox(subscription boolean DEFAULT false) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT message FROM copies WHERE device = session_user AND active()
        AND (NOT subscription OR EXISTS (SELECT FROM subscribers WHERE device = session_user))
    ORDER BY message;
$$;

CREATE FUNCTION public.grants() RETURNS SETOF name
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT device FROM installations WHERE active() AND state = 'active'
        AND (SELECT verified FROM room) ORDER BY device;
$$;

CREATE FUNCTION public.acknowledge(message_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    now_tick integer;
BEGIN
    SELECT tick INTO now_tick FROM room FOR UPDATE;
    IF NOT active() THEN RETURN false; END IF;
    UPDATE messages m SET first_delivery = coalesce(m.first_delivery, now_tick)
    FROM installations sender, installations recipient
    WHERE m.id = message_id AND sender.device = m.sender AND recipient.device = session_user
        AND recipient.state = 'active' AND recipient.person <> sender.person
        AND EXISTS (SELECT FROM copies c WHERE c.message = m.id AND c.device = session_user);
    RETURN FOUND;
END
$$;

GRANT EXECUTE ON FUNCTION approve(text,name,name), remove_device(name), submit(text,integer),
    subscribe(), inbox(boolean), grants(), acknowledge(text) TO clients;
