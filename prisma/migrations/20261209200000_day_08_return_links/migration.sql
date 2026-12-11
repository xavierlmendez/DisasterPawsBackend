-- Day 8: a return link is the key to a report, for an owner and for a holder alike.
-- See docs/adr/0004-a-return-link-is-the-key.md.
--
-- A token is 24 random bytes written as 32 base64url characters. The app makes every new one in
-- newReturnToken() (src/reports/return-token.ts). Rows that already exist get theirs here, from
-- the database's own secure random source, never from the row's id.
--
-- Written by hand. Postgres 16 has gen_random_uuid() built in; pgcrypto's gen_random_bytes() would
-- need an extension, so it is not used. A version 4 UUID carries 122 random bits from the same
-- source (pg_strong_random). Its version digit (13th hex digit) and variant digit (17th) are not
-- fully random, so both are dropped: each UUID gives 30 random hex digits. Two of them give 60,
-- of which 48 (24 bytes) are used.
CREATE FUNCTION "pg_temp"."day08_random_token"() RETURNS TEXT LANGUAGE sql VOLATILE AS $$
  SELECT translate(
    encode(decode(substr(a || b, 1, 48), 'hex'), 'base64'),
    '+/', '-_'
  )
  FROM (
    SELECT
      substr(u1, 1, 12) || substr(u1, 14, 3) || substr(u1, 18, 15) AS a,
      substr(u2, 1, 12) || substr(u2, 14, 3) || substr(u2, 18, 15) AS b
    FROM (
      SELECT replace(gen_random_uuid()::text, '-', '') AS u1,
             replace(gen_random_uuid()::text, '-', '') AS u2
    ) AS uuids
  ) AS digits
$$;

-- FoundReport: add the token, give every existing row one, then require it.
ALTER TABLE "FoundReport" ADD COLUMN "returnToken" TEXT;
UPDATE "FoundReport" SET "returnToken" = "pg_temp"."day08_random_token"();
ALTER TABLE "FoundReport" ALTER COLUMN "returnToken" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "FoundReport_returnToken_key" ON "FoundReport"("returnToken");

-- LostReport: the schema's cuid() fallback is gone (it was made by Prisma, not by the database, so
-- there is no column default to drop). Any token that is not 32 base64url characters is replaced.
UPDATE "LostReport" SET "returnToken" = "pg_temp"."day08_random_token"()
WHERE "returnToken" !~ '^[A-Za-z0-9_-]{32}$';

-- From now on the database refuses a token of any other shape, on both tables.
ALTER TABLE "LostReport" ADD CONSTRAINT "LostReport_returnToken_shape_check" CHECK (
  "returnToken" ~ '^[A-Za-z0-9_-]{32}$'
);
ALTER TABLE "FoundReport" ADD CONSTRAINT "FoundReport_returnToken_shape_check" CHECK (
  "returnToken" ~ '^[A-Za-z0-9_-]{32}$'
);

DROP FUNCTION "pg_temp"."day08_random_token"();
