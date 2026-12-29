-- The history keeps some revisions of a deck, not every one. A kept revision has all its parts. Of the others, a part stays
-- only for a while after it was replaced, for editors that still work from it.
ALTER TABLE deck
    -- The members with changes since the last kept revision.
    ADD COLUMN unkept uuid[] NOT NULL DEFAULT '{}',
    -- The bytes that members replaced since then while the deck had new work of others.
    ADD COLUMN replaced integer NOT NULL DEFAULT 0,
    -- The stored bytes that the kept revisions of each kind hold.
    ADD COLUMN history_bytes bigint[] NOT NULL DEFAULT '{0,0,0}';
ALTER TABLE deck_mutation
    -- 1: after an interval. 2: before a member changes the work of another one. 3: before a large change.
    ADD COLUMN kept smallint CHECK (kept BETWEEN 1 AND 3),
    ADD COLUMN kept_at timestamptz,
    -- The replaced parts for which this is the newest kept revision.
    ADD COLUMN kept_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE deck_part
    -- The revision that replaced this part. NULL is a present part.
    ADD COLUMN superseded bigint,
    ADD COLUMN superseded_at timestamptz,
    -- No kept revision has this replaced part.
    ADD COLUMN unkept boolean NOT NULL DEFAULT false;

-- Every revision from before this migration is kept.
UPDATE deck_part p SET superseded=n.next FROM (
    SELECT organization,actor,deck_id,part,revision,
        lead(revision) OVER (PARTITION BY organization,actor,deck_id,part ORDER BY revision) AS next FROM deck_part
) n WHERE n.next IS NOT NULL
    AND (p.organization,p.actor,p.deck_id,p.part,p.revision)=(n.organization,n.actor,n.deck_id,n.part,n.revision);
UPDATE deck_mutation m SET kept=1,kept_at=occurred_at FROM deck d
    WHERE (d.organization,d.id)=(m.organization,m.deck_id) AND m.revision<d.revision
    AND m.action IN ('create','save','rename','duplicate','restore','import');
CREATE INDEX deck_kept ON deck_mutation (organization,deck_id,revision) WHERE kept IS NOT NULL;
CREATE INDEX deck_part_replaced ON deck_part (organization,deck_id,superseded) WHERE superseded IS NOT NULL;
CREATE INDEX deck_part_present ON deck_part (organization,actor) WHERE superseded IS NULL;
UPDATE deck_mutation m SET kept_bytes=held.bytes FROM (
    SELECT p.organization,p.deck_id,k.revision,sum(pg_column_size(p.body)) AS bytes FROM deck_part p
    CROSS JOIN LATERAL (SELECT max(revision) AS revision FROM deck_mutation k
        WHERE k.organization=p.organization AND k.deck_id=p.deck_id AND k.kept IS NOT NULL AND k.revision<p.superseded) k
    WHERE p.superseded IS NOT NULL AND p.body IS NOT NULL AND p.revision<=k.revision GROUP BY p.organization,p.deck_id,k.revision
) held WHERE (m.organization,m.deck_id,m.revision)=(held.organization,held.deck_id,held.revision) AND m.kept IS NOT NULL;
UPDATE deck d SET history_bytes[1]=held.bytes FROM (
    SELECT organization,deck_id,sum(kept_bytes)::bigint AS bytes FROM deck_mutation WHERE kept IS NOT NULL GROUP BY organization,deck_id
) held WHERE (d.organization,d.id)=(held.organization,held.deck_id);

-- Every new part marks the one that it replaces.
CREATE FUNCTION replace_deck_parts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    UPDATE deck_part p SET superseded=a.revision,superseded_at=clock_timestamp(),unkept=true FROM added a
        WHERE (p.organization,p.actor,p.deck_id,p.part)=(a.organization,a.actor,a.deck_id,a.part)
          AND p.superseded IS NULL AND p.revision<a.revision;
    RETURN NULL;
END $$;
CREATE TRIGGER replaced AFTER INSERT ON deck_part REFERENCING NEW TABLE AS added
    FOR EACH STATEMENT EXECUTE FUNCTION replace_deck_parts();

-- The bytes for each kind of kept revisions of a deck: 1 GiB, or a quarter of what those of its owner have left of 20 GiB.
-- So no deck takes the last part, and every one has at least 64 MiB.
CREATE FUNCTION history_share(tenant text, target uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT greatest(67108864, least(1073741824, (21474836480 -
        (SELECT sum(o.history_bytes[1]+o.history_bytes[2]+o.history_bytes[3]) FROM deck o
         WHERE (o.organization,o.actor)=(d.organization,d.actor))) / 4))::bigint
    FROM deck d WHERE d.organization=tenant AND d.id=target
$$;

-- Whether revisions from before large changes of a deck have room for NEED more bytes. Those older than 30 days give way.
CREATE FUNCTION history_room(tenant text, target uuid, need bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT least(need,67108864) + d.history_bytes[3] - (SELECT coalesce(sum(kept_bytes),0) FROM deck_mutation
        WHERE organization=tenant AND deck_id=target AND kept=3 AND kept_at < now() - interval '30 days')
        <= history_share(tenant,target)
    FROM deck d WHERE d.organization=tenant AND d.id=target
$$;

-- Removes a kept revision from the history and returns the bytes that its kind has less. Parts that an earlier kept revision
-- has too stay and count there.
CREATE FUNCTION release_deck_revision(tenant text, target uuid, old bigint) RETURNS bigint
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    kind smallint;
    before record;
    after bigint;
    moved bigint;
    gone bigint;
BEGIN
    SELECT kept INTO kind FROM deck_mutation WHERE organization=tenant AND deck_id=target AND revision=old AND kept IS NOT NULL;
    SELECT revision,kept INTO before FROM deck_mutation
        WHERE organization=tenant AND deck_id=target AND revision<old AND kept IS NOT NULL ORDER BY revision DESC LIMIT 1;
    SELECT min(revision) INTO after FROM deck_mutation
        WHERE organization=tenant AND deck_id=target AND revision>old AND kept IS NOT NULL;
    SELECT coalesce(sum(pg_column_size(body)),0) INTO moved FROM deck_part
        WHERE organization=tenant AND deck_id=target AND superseded>old AND (after IS NULL OR superseded<=after)
          AND revision<=before.revision;
    WITH removed AS (
        DELETE FROM deck_part WHERE organization=tenant AND deck_id=target
            AND superseded>old AND (after IS NULL OR superseded<=after)
            AND revision<=old AND (before.revision IS NULL OR revision>before.revision)
        RETURNING pg_column_size(body) AS bytes
    ) SELECT coalesce(sum(bytes),0) INTO gone FROM removed;
    UPDATE deck_mutation SET kept=NULL,kept_at=NULL,kept_bytes=0
        WHERE organization=tenant AND deck_id=target AND revision=old AND kept IS NOT NULL;
    UPDATE deck SET history_bytes[kind]=history_bytes[kind]-moved-gone WHERE organization=tenant AND id=target;
    IF before.revision IS NULL THEN RETURN gone; END IF;
    UPDATE deck_mutation SET kept_bytes=kept_bytes+moved
        WHERE organization=tenant AND deck_id=target AND revision=before.revision AND kept IS NOT NULL;
    UPDATE deck SET history_bytes[before.kept]=history_bytes[before.kept]+moved WHERE organization=tenant AND id=target;
    RETURN gone + CASE WHEN before.kept=kind THEN 0 ELSE moved END;
END $$;

-- The bytes of OLD between the first and the last difference to NEW.
CREATE FUNCTION replaced_bytes(old bytea, new bytea) RETURNS integer LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    size integer := length(old);
    other integer := length(new);
    front integer := 0;
    back integer := 0;
    high integer := least(size,other);
    middle integer;
BEGIN
    WHILE front < high LOOP
        middle := (front+high+1)/2;
        IF substring(old,1,middle)=substring(new,1,middle) THEN front := middle; ELSE high := middle-1; END IF;
    END LOOP;
    high := least(size,other)-front;
    WHILE back < high LOOP
        middle := (back+high+1)/2;
        IF substring(old,size-middle+1)=substring(new,other-middle+1) THEN back := middle; ELSE high := middle-1; END IF;
    END LOOP;
    RETURN size-front-back;
END $$;

-- Runs once after a change stored its parts. It decides whether the history keeps the revision before the change, and removes
-- what gives way. The application itself may not delete or change parts. The oldest kept revision gives way to a new one of
-- the same kind, one from before a large change only after 30 days. So no member can push out the history with many large
-- changes. A change removes no more than it needs, so an earlier, larger history is not cut down.
CREATE FUNCTION settle_deck(tenant text, target uuid, member uuid, restored boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    d record;
    latest record;
    need bigint;
    large boolean;
    others boolean;
    age interval;
    due interval;
    reason smallint;
    added bigint;
    surplus bigint;
    old bigint;
BEGIN
    SELECT revision,unkept,replaced,history_bytes INTO d FROM deck WHERE organization=tenant AND id=target FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    -- A large change restores a revision, replaces ten slides, removes a slide or takes more than half of a part away.
    SELECT coalesce(sum(pg_column_size(p.body)),0),
           restored OR count(*) FILTER (WHERE p.part LIKE 'slide:%' AND p.body IS NOT NULL) >= 10
           OR coalesce(bool_or(p.part LIKE 'slide:%' AND p.body IS NOT NULL AND n.body IS NULL),false)
           OR coalesce(bool_or(p.body_bytes-coalesce(n.body_bytes,0) >= 4096 AND coalesce(n.body_bytes,0)*2 < p.body_bytes),false)
      INTO need,large
      FROM deck_part p JOIN deck_part n
        ON (n.organization,n.actor,n.deck_id,n.part,n.revision)=(p.organization,p.actor,p.deck_id,p.part,p.superseded)
      WHERE p.organization=tenant AND p.deck_id=target AND p.superseded=d.revision;
    SELECT revision,kept,occurred_at INTO latest FROM deck_mutation
        WHERE organization=tenant AND deck_id=target AND kept IS NOT NULL ORDER BY revision DESC LIMIT 1;
    others := array_remove(d.unkept,member) <> '{}';
    age := coalesce(clock_timestamp()-latest.occurred_at,interval '1000 years');
    -- The time between two kept revisions grows with the history, so that it reaches far back.
    due := CASE WHEN d.history_bytes[1] < 67108864 THEN interval '5 minutes'
        WHEN d.history_bytes[1] < 268435456 THEN interval '1 hour' ELSE interval '1 day' END;
    IF others AND NOT large AND age < interval '1 minute' THEN
        -- A part that shrinks by the limit is not read. So a large part is read only by a request that stores one.
        SELECT least(1000000,d.replaced+coalesce(sum(CASE WHEN p.body_bytes-coalesce(n.body_bytes,0) >= 1000 THEN 1000
              ELSE replaced_bytes(convert_to(p.body::text,'UTF8'),convert_to(n.body::text,'UTF8')) END),0))
          INTO d.replaced
          FROM deck_part p JOIN deck_part n
            ON (n.organization,n.actor,n.deck_id,n.part,n.revision)=(p.organization,p.actor,p.deck_id,p.part,p.superseded)
          WHERE p.organization=tenant AND p.deck_id=target AND p.superseded=d.revision AND p.body IS NOT NULL
            AND (p.part='meta' OR p.part LIKE 'slide:%');
    END IF;
    -- The work of others comes before the interval, because later changes of the same member push out what is kept for that.
    reason := CASE
        WHEN large AND history_room(tenant,target,need) THEN 3
        WHEN others AND (large OR d.replaced >= 1000 OR age >= interval '1 minute') THEN 2
        WHEN age >= due THEN 1
    END;
    IF reason IS NOT NULL THEN
        UPDATE deck_mutation SET kept=reason,kept_at=now() WHERE organization=tenant AND deck_id=target AND revision=d.revision-1
            AND action IN ('create','save','rename','duplicate','restore','import') AND kept IS NULL;
        IF FOUND THEN
            latest.revision := d.revision-1;
            latest.kept := reason;
            d.unkept := '{}';
            d.replaced := 0;
        END IF;
    END IF;
    UPDATE deck SET unkept=array_append(array_remove(d.unkept,member),member),replaced=d.replaced WHERE organization=tenant AND id=target;
    WITH held AS (
        UPDATE deck_part SET unkept=false WHERE organization=tenant AND deck_id=target AND superseded=d.revision
            AND revision<=latest.revision RETURNING pg_column_size(body) AS bytes
    ) SELECT coalesce(sum(bytes),0) INTO added FROM held;
    IF added > 0 THEN
        UPDATE deck_mutation SET kept_bytes=kept_bytes+added
            WHERE organization=tenant AND deck_id=target AND revision=latest.revision AND kept IS NOT NULL;
        UPDATE deck SET history_bytes[latest.kept]=history_bytes[latest.kept]+added WHERE organization=tenant AND id=target;
        surplus := least(added, d.history_bytes[latest.kept]+added-history_share(tenant,target));
        WHILE surplus > 0 LOOP
            -- The newest kept revision stays, also when it needs more than the share alone.
            SELECT revision INTO old FROM deck_mutation
                WHERE organization=tenant AND deck_id=target AND kept=latest.kept AND revision<latest.revision
                  AND (kept < 3 OR kept_at < now() - interval '30 days') ORDER BY revision LIMIT 1;
            EXIT WHEN NOT FOUND;
            surplus := surplus-release_deck_revision(tenant,target,old);
        END LOOP;
    END IF;
    -- An editor that works from an earlier revision needs its parts to join the changes. They stay for a minute, and the
    -- newest 16 MiB longer.
    DELETE FROM deck_part p USING (
        SELECT actor,part,revision,superseded_at,
            sum(coalesce(pg_column_size(body),0)) OVER (ORDER BY superseded DESC,part) - coalesce(pg_column_size(body),0) AS newer
        FROM deck_part WHERE organization=tenant AND deck_id=target AND superseded IS NOT NULL AND unkept
    ) o WHERE p.organization=tenant AND p.deck_id=target AND (p.actor,p.part,p.revision)=(o.actor,o.part,o.revision)
        AND o.newer >= 16777216 AND o.superseded_at < clock_timestamp() - interval '1 minute'
        -- The previous release does not take the mark away. It can still store changes after this migration.
        AND NOT EXISTS (SELECT FROM deck_mutation k WHERE k.organization=tenant AND k.deck_id=target AND k.kept IS NOT NULL
            AND k.revision>=p.revision AND k.revision<p.superseded);
END $$;
CREATE INDEX deck_part_unkept ON deck_part (organization,deck_id,superseded) WHERE superseded IS NOT NULL AND unkept;

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON deck_part FROM %1$I', runtime);
    REVOKE ALL ON FUNCTION history_share(text, uuid), history_room(text, uuid, bigint), replace_deck_parts(),
        replaced_bytes(bytea, bytea), release_deck_revision(text, uuid, bigint), settle_deck(text, uuid, uuid, boolean) FROM PUBLIC;
    EXECUTE format('GRANT EXECUTE ON FUNCTION history_share(text, uuid), history_room(text, uuid, bigint),
        settle_deck(text, uuid, uuid, boolean) TO %1$I', runtime);
END $$;
