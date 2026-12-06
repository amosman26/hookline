import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import {
  attemptPartitionName,
  createDb,
  deliveries,
  deliveryAttempts,
  dropExpiredAttemptPartitions,
  endpoints,
  ensureAttemptPartitions,
  events,
  listAttemptPartitions,
  maintainAttemptPartitions,
  migrationsFolder,
  monthStart,
  projects,
  runMigrations,
  type DbHandle,
} from "../src";

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl && process.env.CI) {
  throw new Error("DATABASE_URL must be set in CI");
}
const describeWithDb = baseUrl ? describe : describe.skip;

async function admin<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: baseUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A fresh, empty database; returns its URL and a function that drops it. */
async function throwawayDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `hookline_test_${randomUUID().replaceAll("-", "")}`;
  await admin((c) => c.query(`CREATE DATABASE "${name}"`));
  const parsed = new URL(baseUrl as string);
  parsed.pathname = `/${name}`;
  return {
    url: parsed.toString(),
    drop: () => admin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).then(),
  };
}

/** Inserts a project, endpoint, event and delivery; returns the delivery id. */
async function newDelivery(handle: DbHandle): Promise<string> {
  const [project] = await handle.db.insert(projects).values({ name: "Acme" }).returning();
  if (!project) throw new Error("insert returned no row");
  const [endpoint] = await handle.db
    .insert(endpoints)
    .values({ projectId: project.id, url: "https://example.com/hooks", secret: "whsec_test" })
    .returning();
  const [event] = await handle.db
    .insert(events)
    .values({ projectId: project.id, type: "order.paid", payload: {} })
    .returning();
  if (!endpoint || !event) throw new Error("insert returned no row");
  const [delivery] = await handle.db
    .insert(deliveries)
    .values({ projectId: project.id, eventId: event.id, endpointId: endpoint.id })
    .returning();
  if (!delivery) throw new Error("insert returned no row");
  return delivery.id;
}

/** Which table each attempt of a delivery physically lives in. */
async function homes(handle: DbHandle, deliveryId: string): Promise<Record<number, string>> {
  const { rows } = await handle.pool.query<{ n: number; home: string }>(
    `SELECT attempt_number AS n, tableoid::regclass::text AS home
     FROM delivery_attempts WHERE delivery_id = $1`,
    [deliveryId],
  );
  return Object.fromEntries(rows.map((r) => [r.n, r.home]));
}

describeWithDb("delivery_attempts partitions", () => {
  let handle: DbHandle;
  let dropDb: () => Promise<void>;

  beforeAll(async () => {
    const created = await throwawayDatabase();
    dropDb = created.drop;
    await runMigrations(created.url);
    handle = createDb(created.url);
  });

  afterAll(async () => {
    await handle?.pool.end();
    await dropDb?.();
  });

  it("is a table partitioned by range on attempted_at", async () => {
    const { rows } = await handle.pool.query<{ def: string }>(
      `SELECT pg_get_partkeydef('delivery_attempts'::regclass) AS def`,
    );
    expect(rows[0]?.def).toBe("RANGE (attempted_at)");
  });

  it("has partitions for this month and the next two after migrating", async () => {
    const names = (await listAttemptPartitions(handle.db)).map((p) => p.name);
    const now = new Date();
    for (const offset of [0, 1, 2]) {
      expect(names).toContain(attemptPartitionName(monthStart(now, offset)));
    }
  });

  it("routes attempts to their month and older ones to the default partition", async () => {
    const deliveryId = await newDelivery(handle);
    const now = new Date();
    await handle.db.insert(deliveryAttempts).values([
      { deliveryId, attemptNumber: 1, durationMs: 5 },
      {
        deliveryId,
        attemptNumber: 2,
        durationMs: 5,
        attemptedAt: new Date("2019-05-05T00:00:00Z"),
      },
    ]);
    expect(await homes(handle, deliveryId)).toEqual({
      1: attemptPartitionName(now),
      2: "delivery_attempts_default",
    });
  });

  it("still deletes attempts with their delivery", async () => {
    const deliveryId = await newDelivery(handle);
    await handle.db
      .insert(deliveryAttempts)
      .values({ deliveryId, attemptNumber: 1, durationMs: 1 });
    await handle.db.delete(deliveries).where(eq(deliveries.id, deliveryId));
    expect(
      await handle.db.$count(deliveryAttempts, eq(deliveryAttempts.deliveryId, deliveryId)),
    ).toBe(0);
  });

  it("creates months ahead once and reports only what it created", async () => {
    const now = new Date("2031-06-15T12:00:00Z");
    expect(await ensureAttemptPartitions(handle.db, { now, monthsAhead: 1 })).toEqual([
      "delivery_attempts_y2031m06",
      "delivery_attempts_y2031m07",
    ]);
    expect(await ensureAttemptPartitions(handle.db, { now, monthsAhead: 1 })).toEqual([]);
  });

  it("moves rows out of the default partition when their month is created", async () => {
    const deliveryId = await newDelivery(handle);
    await handle.db.insert(deliveryAttempts).values([
      {
        deliveryId,
        attemptNumber: 1,
        durationMs: 1,
        attemptedAt: new Date("2032-03-01T00:00:00Z"),
      },
      {
        deliveryId,
        attemptNumber: 2,
        durationMs: 1,
        attemptedAt: new Date("2032-03-31T23:59:59Z"),
      },
      {
        deliveryId,
        attemptNumber: 3,
        durationMs: 1,
        attemptedAt: new Date("2032-04-01T00:00:00Z"),
      },
    ]);
    expect(Object.values(await homes(handle, deliveryId))).toEqual(
      Array(3).fill("delivery_attempts_default"),
    );

    await ensureAttemptPartitions(handle.db, {
      now: new Date("2032-03-10T00:00:00Z"),
      monthsAhead: 0,
    });
    expect(await homes(handle, deliveryId)).toEqual({
      1: "delivery_attempts_y2032m03",
      2: "delivery_attempts_y2032m03",
      3: "delivery_attempts_default",
    });
    // The moved rows are still found through the parent, indexes included.
    const rows = await handle.db
      .select()
      .from(deliveryAttempts)
      .where(eq(deliveryAttempts.deliveryId, deliveryId));
    expect(rows).toHaveLength(3);
  });

  it("survives several workers maintaining at once", async () => {
    const now = new Date("2033-01-20T00:00:00Z");
    const results = await Promise.all(
      Array.from({ length: 5 }, () => ensureAttemptPartitions(handle.db, { now })),
    );
    expect(results.flat().sort()).toEqual([
      "delivery_attempts_y2033m01",
      "delivery_attempts_y2033m02",
      "delivery_attempts_y2033m03",
    ]);
  });

  it("drops only months that ended before the retention window", async () => {
    await ensureAttemptPartitions(handle.db, {
      now: new Date("2034-01-01T00:00:00Z"),
      monthsAhead: 3,
    });
    const deliveryId = await newDelivery(handle);
    await handle.db.insert(deliveryAttempts).values([
      {
        deliveryId,
        attemptNumber: 1,
        durationMs: 1,
        attemptedAt: new Date("2034-01-15T00:00:00Z"),
      },
      {
        deliveryId,
        attemptNumber: 2,
        durationMs: 1,
        attemptedAt: new Date("2034-02-15T00:00:00Z"),
      },
    ]);

    // 30 days before 2034-03-03 is 2034-02-01: January ended exactly then.
    const dropped = await dropExpiredAttemptPartitions(handle.db, {
      now: new Date("2034-03-03T00:00:00Z"),
      retentionDays: 30,
    });
    expect(dropped).toContain("delivery_attempts_y2034m01");
    expect(dropped).not.toContain("delivery_attempts_y2034m02");
    expect(Object.keys(await homes(handle, deliveryId))).toEqual(["2"]);

    const names = (await listAttemptPartitions(handle.db)).map((p) => p.name);
    expect(names).not.toContain("delivery_attempts_y2034m01");
    expect(names).toContain("delivery_attempts_y2034m02");
    const { rows } = await handle.pool.query(
      `SELECT 1 FROM pg_class WHERE relname = 'delivery_attempts_default'`,
    );
    expect(rows).toHaveLength(1);
  });

  it("keeps everything when retention is off", async () => {
    const before = await listAttemptPartitions(handle.db);
    const result = await maintainAttemptPartitions(handle.db, {
      now: new Date("2040-01-01T00:00:00Z"),
      retentionDays: null,
      monthsAhead: 0,
    });
    expect(result).toEqual({ created: ["delivery_attempts_y2040m01"], dropped: [] });
    const after = await listAttemptPartitions(handle.db);
    expect(after).toHaveLength(before.length + 1);
  });

  it("refuses nonsense settings", async () => {
    await expect(dropExpiredAttemptPartitions(handle.db, { retentionDays: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(ensureAttemptPartitions(handle.db, { monthsAhead: -1 })).rejects.toThrow(
      RangeError,
    );
  });
});

describeWithDb("migration 0005 on a database with attempts", () => {
  let handle: DbHandle;
  let dropDb: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(async () => {
    const created = await throwawayDatabase();
    dropDb = created.drop;

    // Migrate to 0004 only: a copy of the folder with the journal cut short.
    oldMigrations = await mkdtemp(join(tmpdir(), "hookline-migrations-"));
    await cp(migrationsFolder, oldMigrations, { recursive: true });
    const journalPath = join(oldMigrations, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const upTo = journal.entries.findIndex((e) => e.tag === "0004_endpoint_previous_secret");
    journal.entries = journal.entries.slice(0, upTo + 1);
    await writeFile(journalPath, JSON.stringify(journal));

    handle = createDb(created.url);
    await migrate(handle.db, { migrationsFolder: oldMigrations });
  });

  afterAll(async () => {
    await handle?.pool.end();
    await dropDb?.();
    if (oldMigrations) await rm(oldMigrations, { recursive: true, force: true });
  });

  it("keeps every attempt and files it under its month", async () => {
    const deliveryId = await newDelivery(handle);
    // Raw SQL: the drizzle schema already describes the new table.
    await handle.pool.query(
      `INSERT INTO delivery_attempts (delivery_id, attempt_number, status_code, duration_ms, response_body, error, attempted_at)
       VALUES ($1, 1, 503, 120, 'busy', NULL, '2026-09-30T23:59:59Z'),
              ($1, 2, NULL, 10000, NULL, 'timeout', '2026-10-01T00:00:00Z'),
              ($1, 3, 200, 35, 'ok', NULL, now())`,
      [deliveryId],
    );
    const before = await handle.pool.query(
      `SELECT * FROM delivery_attempts ORDER BY attempt_number`,
    );

    await runMigrations(handle.pool.options.connectionString as string);

    const after = await handle.pool.query(
      `SELECT * FROM delivery_attempts ORDER BY attempt_number`,
    );
    expect(after.rows).toEqual(before.rows);
    expect(await homes(handle, deliveryId)).toEqual({
      1: "delivery_attempts_y2026m09",
      2: "delivery_attempts_y2026m10",
      3: attemptPartitionName(new Date()),
    });
    const { rows } = await handle.pool.query(
      `SELECT 1 FROM pg_class WHERE relname = 'delivery_attempts_unpartitioned'`,
    );
    expect(rows).toHaveLength(0);
  });
});
