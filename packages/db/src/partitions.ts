import { sql } from "drizzle-orm";
import type { Database } from "./client";

/**
 * Monthly partitions of delivery_attempts (migration 0005).
 *
 * Partitions cover one UTC month each and are named delivery_attempts_yYYYYmMM.
 * Creating them is done by the SQL function
 * hookline_ensure_delivery_attempts_partition, so the migration and this job
 * share one implementation; this module decides which months to ask for and
 * drops the ones past retention. delivery_attempts_default catches anything
 * outside the created months and is never dropped.
 */

const PARTITION_NAME = /^delivery_attempts_y(\d{4})m(\d{2})$/;

/** Months created ahead of the current one, so a missed run or two is harmless. */
export const DEFAULT_MONTHS_AHEAD = 2;

export interface AttemptPartition {
  name: string;
  /** Inclusive lower bound: midnight UTC on the first of the month. */
  from: Date;
  /** Exclusive upper bound: the first of the next month. */
  to: Date;
}

/** Midnight UTC on the first day of the month `offset` months after `date`'s. */
export function monthStart(date: Date, offset = 0): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
}

/** The partition name for the UTC month containing `date`. */
export function attemptPartitionName(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `delivery_attempts_y${year}m${month}`;
}

/** The month a partition covers, or null if `name` isn't a monthly partition. */
export function parseAttemptPartitionName(name: string): AttemptPartition | null {
  const match = PARTITION_NAME.exec(name);
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  const from = new Date(Date.UTC(Number(match[1]), month - 1, 1));
  return { name, from, to: monthStart(from, 1) };
}

/** Monthly partitions currently attached to delivery_attempts, oldest first. */
export async function listAttemptPartitions(db: Database): Promise<AttemptPartition[]> {
  const result = await db.execute<{ name: string }>(sql`
    SELECT c.relname AS name
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.delivery_attempts'::regclass
  `);
  return result.rows
    .map((row) => parseAttemptPartitionName(row.name))
    .filter((p): p is AttemptPartition => p !== null)
    .sort((a, b) => a.from.getTime() - b.from.getTime());
}

/**
 * Makes sure partitions exist for the current month and `monthsAhead` after
 * it. Rows that landed in the default partition for one of those months are
 * moved into the new partition. Returns the names it created.
 */
export async function ensureAttemptPartitions(
  db: Database,
  {
    now = new Date(),
    monthsAhead = DEFAULT_MONTHS_AHEAD,
  }: { now?: Date; monthsAhead?: number } = {},
): Promise<string[]> {
  if (!Number.isInteger(monthsAhead) || monthsAhead < 0) {
    throw new RangeError(`monthsAhead must be a non-negative integer, got ${monthsAhead}`);
  }
  const created: string[] = [];
  for (let offset = 0; offset <= monthsAhead; offset++) {
    const month = monthStart(now, offset);
    const result = await db.execute<{ created: boolean }>(
      sql`SELECT hookline_ensure_delivery_attempts_partition(${month.toISOString()}::timestamptz) AS created`,
    );
    if (result.rows[0]?.created) created.push(attemptPartitionName(month));
  }
  return created;
}

/**
 * Drops every monthly partition whose whole month ended at least
 * `retentionDays` before `now`. A month is kept while any of it is inside the
 * window, so attempts live for between retentionDays and about a month more.
 * Returns the names it dropped.
 */
export async function dropExpiredAttemptPartitions(
  db: Database,
  { now = new Date(), retentionDays }: { now?: Date; retentionDays: number },
): Promise<string[]> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new RangeError(`retentionDays must be a positive integer, got ${retentionDays}`);
  }
  const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  const expired = (await listAttemptPartitions(db)).filter((p) => p.to.getTime() <= cutoff);

  const dropped: string[] = [];
  for (const partition of expired) {
    await db.transaction(async (tx) => {
      // Same lock as the SQL function, so a drop never races a create.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('hookline.delivery_attempts.partitions'))`,
      );
      await tx.execute(
        sql`DROP TABLE IF EXISTS ${sql.identifier("public")}.${sql.identifier(partition.name)}`,
      );
    });
    dropped.push(partition.name);
  }
  return dropped;
}

export interface PartitionMaintenanceResult {
  created: string[];
  dropped: string[];
}

/**
 * One maintenance pass: create upcoming months, then drop expired ones.
 * `retentionDays: null` keeps attempts forever.
 */
export async function maintainAttemptPartitions(
  db: Database,
  options: { now?: Date; retentionDays: number | null; monthsAhead?: number },
): Promise<PartitionMaintenanceResult> {
  const now = options.now ?? new Date();
  const created = await ensureAttemptPartitions(db, { now, monthsAhead: options.monthsAhead });
  const dropped =
    options.retentionDays === null
      ? []
      : await dropExpiredAttemptPartitions(db, { now, retentionDays: options.retentionDays });
  return { created, dropped };
}
