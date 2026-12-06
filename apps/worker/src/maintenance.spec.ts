import type { Database, PartitionMaintenanceResult } from "@hookline/db";
import {
  DEFAULT_RETENTION_DAYS,
  retentionDaysFromEnv,
  startPartitionMaintenance,
} from "./maintenance";

describe("retentionDaysFromEnv", () => {
  it("defaults to 90 days", () => {
    expect(retentionDaysFromEnv({})).toBe(DEFAULT_RETENTION_DAYS);
    expect(retentionDaysFromEnv({ DELIVERY_ATTEMPT_RETENTION_DAYS: " " })).toBe(90);
  });

  it("reads a whole number of days", () => {
    expect(retentionDaysFromEnv({ DELIVERY_ATTEMPT_RETENTION_DAYS: "30" })).toBe(30);
    expect(retentionDaysFromEnv({ DELIVERY_ATTEMPT_RETENTION_DAYS: " 400 " })).toBe(400);
  });

  it("treats 0 as keep everything", () => {
    expect(retentionDaysFromEnv({ DELIVERY_ATTEMPT_RETENTION_DAYS: "0" })).toBeNull();
  });

  it.each(["-1", "1.5", "30d", "abc", "1e3", "99999999999999999999"])("refuses %s", (raw) => {
    expect(() => retentionDaysFromEnv({ DELIVERY_ATTEMPT_RETENTION_DAYS: raw })).toThrow(
      /DELIVERY_ATTEMPT_RETENTION_DAYS/,
    );
  });
});

describe("startPartitionMaintenance", () => {
  const db = {} as Database;
  const quiet = () => ({ log: jest.fn(), error: jest.fn() });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("runs straight away with the configured retention and logs changes", async () => {
    const log = quiet();
    const maintain = jest.fn(async (): Promise<PartitionMaintenanceResult> => ({
      created: ["delivery_attempts_y2027m02"],
      dropped: ["delivery_attempts_y2026m10", "delivery_attempts_y2026m11"],
    }));
    const job = startPartitionMaintenance({ db, retentionDays: 30, log, maintain });
    await job.firstRun;
    await job.stop();

    expect(maintain).toHaveBeenCalledWith(db, { retentionDays: 30 });
    expect(log.log).toHaveBeenCalledWith("attempt partitions created: delivery_attempts_y2027m02");
    expect(log.log).toHaveBeenCalledWith(
      "attempt partitions dropped: delivery_attempts_y2026m10, delivery_attempts_y2026m11",
    );
  });

  it("says nothing when there was nothing to do", async () => {
    const log = quiet();
    const job = startPartitionMaintenance({
      db,
      retentionDays: null,
      log,
      maintain: async () => ({ created: [], dropped: [] }),
    });
    await job.firstRun;
    await job.stop();
    expect(log.log).not.toHaveBeenCalled();
  });

  it("logs a failed pass and keeps going", async () => {
    const log = quiet();
    let calls = 0;
    const job = startPartitionMaintenance({
      db,
      retentionDays: 90,
      intervalMs: 10,
      log,
      maintain: async () => {
        calls++;
        if (calls === 1) throw new Error("connection refused");
        return { created: [], dropped: [] };
      },
    });
    await expect(job.firstRun).resolves.toBeUndefined();
    await sleep(50);
    await job.stop();

    expect(log.error).toHaveBeenCalledWith(
      "attempt partition maintenance failed: connection refused",
    );
    expect(calls).toBeGreaterThan(1);
  });

  it("never runs two passes at once and stop waits for the one in progress", async () => {
    let active = 0;
    let maxActive = 0;
    let finished = 0;
    const job = startPartitionMaintenance({
      db,
      retentionDays: 90,
      intervalMs: 5,
      log: quiet(),
      maintain: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await sleep(30);
        active--;
        finished++;
        return { created: [], dropped: [] };
      },
    });
    await sleep(80);
    await job.stop();
    const afterStop = finished;
    await sleep(40);

    expect(maxActive).toBe(1);
    expect(active).toBe(0);
    expect(finished).toBe(afterStop);
  });
});
