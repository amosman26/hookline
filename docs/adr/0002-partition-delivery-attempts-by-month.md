# ADR 0002: Partition delivery attempts by month and drop old months

- Status: accepted
- Date: 2026-12-06
- Applies to: `packages/db` (migration 0005, `partitions.ts`), `apps/worker` (maintenance)

## Context

`delivery_attempts` gets one row per HTTP request the worker makes, including every
retry, and each row can carry up to 4 KB of response body. It is the fastest-growing
table by a wide margin and the only one whose rows are pure history: nothing reads an
attempt to decide what to do next. People look at recent attempts in the dashboard;
attempts from months ago are rarely useful and cost disk, vacuum time and backup size.

Deleting old rows with `DELETE ... WHERE attempted_at < cutoff` works on a small table
and gets worse as it grows: it writes a dead tuple per row, bloats the table and its
indexes until vacuum catches up, and competes with the worker's inserts.

## Decision

- `delivery_attempts` is **range-partitioned on `attempted_at`, one partition per UTC
  month**, named `delivery_attempts_yYYYYmMM`, plus a `delivery_attempts_default`
  partition.
- **Retention drops whole months.** A month's partition is dropped once the entire month
  ended at least `DELIVERY_ATTEMPT_RETENTION_DAYS` ago (default 90; `0` keeps
  everything). Dropping a partition is a metadata change: no dead tuples, no vacuum debt.
  An attempt therefore lives between the retention period and about one month longer.
- **The worker does the maintenance**, at start-up and every 6 hours: create the current
  month and the next two, then drop expired months. There is no separate cron to forget to
  deploy. Several workers can run it at once; a transaction-level advisory lock serialises
  creates and drops.
- **Creating a partition lives in one SQL function**,
  `hookline_ensure_delivery_attempts_partition(month)`, used by both the migration and the
  worker, so the naming and bounds can't drift apart.
- **The default partition is a safety net.** If maintenance falls behind, attempts for a
  month without a partition land in the default partition instead of failing, so recording
  an attempt never depends on the maintenance job. When that month's partition is created
  later, its rows are moved out of the default partition in the same transaction (Postgres
  refuses to create a partition while the default holds rows for its range).
- **Bounds are UTC months, computed in UTC.** Month arithmetic on `timestamptz` follows the
  session time zone and would shift bounds by an hour across daylight saving changes.

## Consequences

- **No database-level uniqueness on `(delivery_id, attempt_number)` any more.** Unique
  constraints on a partitioned table must include the partition key, which would make that
  one meaningless. It is now a plain index (it still serves the attempt timeline). The
  guarantee that an attempt is recorded once comes from the worker's compare-and-set on
  `deliveries.attempt_count`, in the same transaction as the insert, which was already the
  mechanism; the unique index was a second line of defence.
- The primary key is `(id, attempted_at)` for the same reason. Nothing references attempts
  by id.
- Migration 0005 copies existing attempts into the new table inside the migration's
  transaction. On a large install that is a long write; run it in a quiet window.
- Dropping a partition takes a brief `ACCESS EXCLUSIVE` lock on the parent table. Inserts
  wait for it; it is short because no rows are scanned.
- Retention applies to attempts only. Deliveries and events are kept, so an old delivery
  can show its status and attempt count with an empty or shortened timeline.
- Drizzle can't express partitioning, so the schema in `schema.ts` describes the columns and
  keys and migration 0005 was written by hand. Future changes to this table need a
  hand-checked migration too.

## Alternatives considered

- **Batched `DELETE` on a schedule.** Simplest, no schema change, but the cost grows with the
  table and lands on the same disk and vacuum as the hot path.
- **pg_partman.** Does exactly this and more, but it is an extension many managed Postgres
  plans don't offer, and the logic needed here is one small function.
- **Daily partitions.** Finer retention, but thirty times the partitions for no practical
  gain at this scale; monthly keeps it to about seven partitions with the default
  retention.
- **Moving attempts to object storage.** Worth considering if long-term audit history is
  ever needed; out of scope for now.
