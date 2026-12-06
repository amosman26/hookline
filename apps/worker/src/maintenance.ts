import {
  maintainAttemptPartitions,
  type Database,
  type PartitionMaintenanceResult,
} from "@hookline/db";

/** Attempts are kept this long unless DELIVERY_ATTEMPT_RETENTION_DAYS says otherwise. */
export const DEFAULT_RETENTION_DAYS = 90;

/** How often the worker creates upcoming partitions and drops expired ones. */
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * DELIVERY_ATTEMPT_RETENTION_DAYS: days of attempt history to keep (default
 * 90). 0 keeps everything. Anything else that isn't a whole number throws, so
 * a typo can't silently delete history.
 */
export function retentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env.DELIVERY_ATTEMPT_RETENTION_DAYS ?? "").trim();
  if (raw === "") return DEFAULT_RETENTION_DAYS;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(
      `DELIVERY_ATTEMPT_RETENTION_DAYS must be a whole number of days (0 keeps everything), got "${raw}"`,
    );
  }
  return value === 0 ? null : value;
}

export interface PartitionMaintenanceOptions {
  db: Database;
  retentionDays: number | null;
  intervalMs?: number;
  log?: Pick<Console, "log" | "error">;
  /** Replaces the real pass in tests. */
  maintain?: (
    db: Database,
    options: { retentionDays: number | null },
  ) => Promise<PartitionMaintenanceResult>;
}

export interface PartitionMaintenance {
  /** Settles when the first pass, started straight away, has finished. */
  firstRun: Promise<void>;
  /** Stops the timer and waits for a pass in progress. */
  stop(): Promise<void>;
}

/**
 * Runs partition maintenance now and then every `intervalMs`. A failed pass is
 * logged and tried again next time: recording attempts never depends on it,
 * because rows for a missing month land in the default partition.
 */
export function startPartitionMaintenance(
  options: PartitionMaintenanceOptions,
): PartitionMaintenance {
  const {
    db,
    retentionDays,
    intervalMs = MAINTENANCE_INTERVAL_MS,
    log = console,
    maintain = maintainAttemptPartitions,
  } = options;
  let running: Promise<void> | undefined;

  const run = (): Promise<void> => {
    // A slow pass (dropping a big month) mustn't overlap the next one.
    running ??= maintain(db, { retentionDays })
      .then(({ created, dropped }) => {
        if (created.length > 0) log.log(`attempt partitions created: ${created.join(", ")}`);
        if (dropped.length > 0) log.log(`attempt partitions dropped: ${dropped.join(", ")}`);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.error(`attempt partition maintenance failed: ${message}`);
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };

  const firstRun = run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();

  return {
    firstRun,
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
