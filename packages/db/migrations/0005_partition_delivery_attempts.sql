-- Partition delivery_attempts by month on attempted_at (UTC).
--
-- Written by hand: drizzle-kit can't express partitioning. The snapshot beside
-- this file matches the result (composite primary key, plain index), so later
-- `drizzle-kit generate` runs see no difference.
--
-- Existing rows are copied into monthly partitions in this transaction. On a
-- large table that is a long write: run it in a quiet window.

ALTER TABLE "delivery_attempts" RENAME TO "delivery_attempts_unpartitioned";
--> statement-breakpoint
CREATE TABLE "delivery_attempts" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"status_code" integer,
	"duration_ms" integer NOT NULL,
	"response_body" text,
	"error" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_attempts_id_attempted_at_pk" PRIMARY KEY("id","attempted_at")
) PARTITION BY RANGE ("attempted_at");
--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "delivery_attempts_delivery_id_attempt_number_idx" ON "delivery_attempts" USING btree ("delivery_id","attempt_number");
--> statement-breakpoint
-- Catches rows for a month whose partition doesn't exist yet, so recording an
-- attempt never fails because maintenance fell behind. The function below
-- moves such rows out when it creates their month.
CREATE TABLE "delivery_attempts_default" PARTITION OF "delivery_attempts" DEFAULT;
--> statement-breakpoint
-- Creates the partition for the UTC month containing `month` unless it exists,
-- and returns whether it created one. Partitions are named
-- delivery_attempts_yYYYYmMM; the retention job relies on that. Serialised
-- with a transaction-level advisory lock so several workers can run it at once.
CREATE FUNCTION "hookline_ensure_delivery_attempts_partition"("month" timestamp with time zone)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
	lower_bound timestamptz := date_trunc('month', "month", 'UTC');
	-- Month arithmetic in UTC: on timestamptz it would follow the session's
	-- time zone and drift by an hour across daylight saving changes.
	upper_bound timestamptz := ((lower_bound AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
	partition_name text := 'delivery_attempts_' || to_char(lower_bound AT TIME ZONE 'UTC', '"y"YYYY"m"MM');
	stray boolean;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtext('hookline.delivery_attempts.partitions'));
	IF to_regclass(format('public.%I', partition_name)) IS NOT NULL THEN
		RETURN false;
	END IF;

	SELECT EXISTS (
		SELECT 1 FROM "delivery_attempts_default"
		WHERE "attempted_at" >= lower_bound AND "attempted_at" < upper_bound
	) INTO stray;

	IF NOT stray THEN
		EXECUTE format(
			'CREATE TABLE public.%I PARTITION OF "delivery_attempts" FOR VALUES FROM (%L) TO (%L)',
			partition_name, lower_bound, upper_bound
		);
	ELSE
		-- Postgres refuses a new partition while the default one holds rows
		-- for its range, so build it as a plain table, move the rows, attach.
		EXECUTE format(
			'CREATE TABLE public.%I (LIKE "delivery_attempts" INCLUDING DEFAULTS)',
			partition_name
		);
		EXECUTE format(
			'WITH moved AS (DELETE FROM "delivery_attempts_default" '
			'WHERE "attempted_at" >= $1 AND "attempted_at" < $2 RETURNING *) '
			'INSERT INTO public.%I SELECT * FROM moved',
			partition_name
		) USING lower_bound, upper_bound;
		EXECUTE format(
			'ALTER TABLE "delivery_attempts" ATTACH PARTITION public.%I FOR VALUES FROM (%L) TO (%L)',
			partition_name, lower_bound, upper_bound
		);
	END IF;
	RETURN true;
END;
$$;
--> statement-breakpoint
-- One partition per month that has attempts, through two months from now.
DO $$
DECLARE
	first_month timestamp;
	last_month timestamp := date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 months';
BEGIN
	SELECT coalesce(min("attempted_at"), now()) AT TIME ZONE 'UTC' INTO first_month
	FROM "delivery_attempts_unpartitioned";
	first_month := date_trunc('month', first_month);
	WHILE first_month <= last_month LOOP
		PERFORM "hookline_ensure_delivery_attempts_partition"(first_month AT TIME ZONE 'UTC');
		first_month := first_month + interval '1 month';
	END LOOP;
END;
$$;
--> statement-breakpoint
INSERT INTO "delivery_attempts"
	("id", "delivery_id", "attempt_number", "status_code", "duration_ms", "response_body", "error", "attempted_at")
SELECT "id", "delivery_id", "attempt_number", "status_code", "duration_ms", "response_body", "error", "attempted_at"
FROM "delivery_attempts_unpartitioned";
--> statement-breakpoint
DROP TABLE "delivery_attempts_unpartitioned";
