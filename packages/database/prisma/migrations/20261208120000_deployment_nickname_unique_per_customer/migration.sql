-- Existing deployments may share the same active nickname (compared case-insensitively) within one organization; rename duplicates before enforcing uniqueness.

DO $body$
DECLARE
  rec RECORD;
  candidate TEXT;
  suffix TEXT;
  attempt INTEGER;
  max_len CONSTANT INTEGER := 100;
BEGIN
  FOR rec IN
    SELECT id, "customerId", nickname
    FROM (
      SELECT
        id,
        "customerId",
        nickname,
        ROW_NUMBER() OVER (
          PARTITION BY "customerId", lower(nickname)
          ORDER BY "startDate", id
        ) AS rn
      FROM "Deployment"
      WHERE "endDate" IS NULL AND nickname <> ''
    ) ranked
    WHERE ranked.rn > 1
    ORDER BY "customerId", lower(nickname), id
  LOOP
    attempt := 0;
    LOOP
      IF attempt = 0 THEN
        suffix := '-' || rec.id::text;
      ELSE
        suffix := '-' || rec.id::text || '-' || attempt::text;
      END IF;
      candidate := rec.nickname || suffix;
      IF length(candidate) > max_len THEN
        candidate := left(rec.nickname, max_len - length(suffix)) || suffix;
      END IF;
      EXIT WHEN NOT EXISTS (
        SELECT 1
        FROM "Deployment" other
        WHERE other."customerId" = rec."customerId"
          AND other."endDate" IS NULL
          AND other.nickname <> ''
          AND lower(other.nickname) = lower(candidate)
          AND other.id <> rec.id
      );
      attempt := attempt + 1;
    END LOOP;
    UPDATE "Deployment" SET nickname = candidate WHERE id = rec.id;
  END LOOP;
END
$body$;

CREATE UNIQUE INDEX IF NOT EXISTS "Deployment_customerId_nickname_active_key"
  ON "Deployment" ("customerId", lower(nickname))
  WHERE "endDate" IS NULL AND nickname <> '';
