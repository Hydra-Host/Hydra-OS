
DO $$
DECLARE
  netbird_org text;
  fk record;
  blocked text;
  changed bigint;
  -- the overlay of each environment: production, staging, dev
  overlay_prefixes cidr[] := ARRAY['100.125.0.0/16', '100.95.0.0/16', '100.110.0.0/16'];
  overlay_prefix cidr;
BEGIN
  SELECT
    min("organizationId")
  INTO
    netbird_org
  FROM
    "Vrf"
  WHERE
    name = 'Netbird'
    AND "deletedAt" IS NULL
  HAVING
    count(DISTINCT "organizationId") = 1;

  IF netbird_org IS NULL THEN
    RAISE NOTICE 'Netbird: no single organization owns a live Netbird VRF, nothing to do';
    RETURN;
  END IF;

  FOREACH overlay_prefix IN ARRAY overlay_prefixes LOOP
    -- a range used outside the Netbird VRF is a customer network here, not the overlay
    IF NOT EXISTS (
      SELECT 1 FROM "IpAddress" ip
      JOIN "Vrf" v ON v.id = ip."vrfId"
      WHERE ip."deletedAt" IS NULL
      AND ip.address <<= overlay_prefix
      AND v.name = 'Netbird'
      AND v."deletedAt" IS NULL
      AND v."organizationId" = netbird_org
    ) THEN
      RAISE NOTICE 'Netbird %: no live addresses in the Netbird VRF, skipped', overlay_prefix;
      CONTINUE;
    END IF;

    SELECT
      string_agg(p.id || ' ' || p.prefix::text, ', ') INTO blocked
    FROM
      "Prefix" p
    WHERE
      p."deletedAt" IS NULL
      AND p.prefix <<= overlay_prefix
      AND p."organizationId" <> netbird_org
      AND (
        EXISTS (SELECT 1 FROM "Gateway" g WHERE g."prefixId" = p.id)
        OR EXISTS (SELECT 1 FROM "IpRange" r WHERE r."prefixId" = p.id AND r."deletedAt" IS NULL)
      );
    IF blocked IS NOT NULL THEN
      RAISE EXCEPTION 'Netbird %: prefixes to archive still hold a gateway or an IP range; clear them first: %', overlay_prefix, blocked;
    END IF;

    UPDATE
      "Prefix"
    SET
      "deletedAt" = now(),
      "updatedAt" = now()
    WHERE
      "deletedAt" IS NULL
      AND prefix <<= overlay_prefix
      AND "organizationId" <> netbird_org;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RAISE NOTICE 'Netbird %: archived % prefix(es) of other organizations', overlay_prefix, changed;

    INSERT INTO "Prefix"
      (id, prefix, "organizationId", description, "updatedAt")
    SELECT
      gen_random_uuid()::text, overlay_prefix, netbird_org, 'Netbird overlay', now()
    WHERE NOT EXISTS (
      SELECT 1 FROM "Prefix"
      WHERE "deletedAt" IS NULL
      AND "organizationId" = netbird_org
      AND "vrfId" IS NULL
      AND prefix = overlay_prefix
    );

    -- one keeper per host: the row on an interface first, then one already in the Netbird organization
    CREATE TEMP TABLE netbird_ip ON COMMIT DROP AS
    SELECT
      ip.id,
      ip."interfaceId",
      first_value(ip.id) OVER w AS keeper,
      first_value(ip."interfaceId") OVER w AS keeper_interface
    FROM
      "IpAddress" ip
    WHERE
      ip."deletedAt" IS NULL
      AND ip.address <<= overlay_prefix
    WINDOW w AS (
      PARTITION BY host(ip.address)
      ORDER BY (ip."interfaceId" IS NOT NULL) DESC, (ip."organizationId" = netbird_org) DESC, ip."createdAt", ip.id
    );

    SELECT
      string_agg(format('%s (keeps %s)', id, keeper), ', ')
    INTO
      blocked
    FROM
      netbird_ip
    WHERE
      "interfaceId" IS DISTINCT FROM keeper_interface AND "interfaceId" IS NOT NULL;
    IF blocked IS NOT NULL THEN
      RAISE EXCEPTION 'Netbird %: one host is live on two interfaces; resolve before migrating: %', overlay_prefix, blocked;
    END IF;

    FOR fk IN
      SELECT
        c.conrelid::regclass AS tbl,
        a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON
        a.attrelid = c.conrelid
        AND a.attnum = c.conkey[1]
      WHERE
        c.contype = 'f'
        AND c.confrelid = '"IpAddress"'::regclass
    LOOP
      EXECUTE format(
        'UPDATE %1$s r SET %2$I = n.keeper FROM netbird_ip n WHERE r.%2$I = n.id AND n.id <> n.keeper',
        fk.tbl, fk.col
      );
    END LOOP;

    UPDATE "IpAddress" ip
    SET "deletedAt" = now(), "updatedAt" = now()
    FROM netbird_ip n
    WHERE ip.id = n.id AND n.id <> n.keeper;
    GET DIAGNOSTICS changed = ROW_COUNT;
    RAISE NOTICE 'Netbird %: soft-deleted % duplicate address row(s)', overlay_prefix, changed;

    UPDATE "IpAddress" ip
    SET "organizationId" = netbird_org, "vrfId" = NULL, "updatedAt" = now()
    FROM netbird_ip n
    WHERE ip.id = n.keeper
      AND n.id = n.keeper
      AND (ip."organizationId" <> netbird_org OR ip."vrfId" IS NOT NULL);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RAISE NOTICE 'Netbird %: moved % address row(s) to the Netbird organization with no VRF', overlay_prefix, changed;

    DROP TABLE netbird_ip;
  END LOOP;
END $$;
