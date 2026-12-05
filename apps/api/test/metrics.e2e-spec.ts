import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { DELIVER_JOB, DELIVERY_QUEUE, type DeliveryJobData } from "@hookline/queue";
import { Queue } from "bullmq";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { freePort } from "./support/free-port";
import { redisUrl } from "./support/test-redis";

async function startApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

/** The value of one sample line, e.g. `name{a="b"} 3`, or undefined. */
function sample(text: string, series: string): number | undefined {
  const line = text.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

// None of these routes touch Postgres, and the pool connects lazily.
const unusedDatabase = "postgres://localhost:5432/unused";

describe("GET /metrics", () => {
  const originalEnv = { ...process.env };
  const prefix = `test-metrics-${randomUUID()}`;
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= unusedDatabase;
    process.env.QUEUE_PREFIX = prefix;
    delete process.env.METRICS_TOKEN;
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
  });

  const scrape = () => request(app.getHttpServer()).get("/metrics").expect(200);

  it("serves Prometheus text without an API key", async () => {
    const res = await scrape();

    expect(res.headers["content-type"]).toMatch(/^text\/plain;/);
    expect(res.headers["content-type"]).toContain("version=0.0.4");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).toContain("# TYPE hookline_http_request_duration_seconds histogram");
    expect(res.text).toContain("# TYPE hookline_queue_jobs gauge");
    // Node.js process metrics come along for free.
    expect(res.text).toContain("process_cpu_user_seconds_total");
  });

  it("times requests by route template and status, including refused ones", async () => {
    await request(app.getHttpServer()).get("/health").expect(200);
    await request(app.getHttpServer()).get(`/v1/deliveries/${randomUUID()}`).expect(401);
    await request(app.getHttpServer()).get(`/v1/deliveries/${randomUUID()}`).expect(401);
    await request(app.getHttpServer()).get(`/no/such/${randomUUID()}`).expect(404);

    const { text } = await scrape();

    expect(
      sample(
        text,
        'hookline_http_request_duration_seconds_count{method="GET",route="/health",status_code="200"}',
      ),
    ).toBe(1);
    // Ids never become label values: both requests share one series.
    expect(
      sample(
        text,
        'hookline_http_request_duration_seconds_count{method="GET",route="/v1/deliveries/:id",status_code="401"}',
      ),
    ).toBe(2);
    expect(
      sample(
        text,
        'hookline_http_request_duration_seconds_count{method="GET",route="(unmatched)",status_code="404"}',
      ),
    ).toBe(1);
    expect(text).not.toContain("/no/such/");
    const healthSum = sample(
      text,
      'hookline_http_request_duration_seconds_sum{method="GET",route="/health",status_code="200"}',
    );
    expect(healthSum).toBeGreaterThan(0);
    expect(healthSum).toBeLessThan(5);
  });
});

// A fresh app, so its first scrape is the one checked: queue_up must reflect
// this scrape's read, not one left over from an earlier scrape.
(redisUrl ? describe : describe.skip)("GET /metrics with Redis", () => {
  const originalEnv = { ...process.env };
  const prefix = `test-metrics-redis-${randomUUID()}`;
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= unusedDatabase;
    process.env.QUEUE_PREFIX = prefix;
    delete process.env.METRICS_TOKEN;
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
  });

  const scrape = () => request(app.getHttpServer()).get("/metrics").expect(200);

  it("reports queue depth by state from Redis", async () => {
    const queue = new Queue<DeliveryJobData>(DELIVERY_QUEUE, {
      connection: { url: redisUrl as string },
      prefix,
    });
    try {
      // No worker runs in this suite, so the jobs stay where they are put.
      await queue.add(DELIVER_JOB, { deliveryId: randomUUID() });
      await queue.add(DELIVER_JOB, { deliveryId: randomUUID() });
      await queue.add(DELIVER_JOB, { deliveryId: randomUUID() }, { delay: 60_000 });

      const { text } = await scrape();

      expect(sample(text, "hookline_queue_up")).toBe(1);
      expect(sample(text, 'hookline_queue_jobs{queue="deliveries",state="waiting"}')).toBe(2);
      expect(sample(text, 'hookline_queue_jobs{queue="deliveries",state="active"}')).toBe(0);
      expect(sample(text, 'hookline_queue_jobs{queue="deliveries",state="delayed"}')).toBe(1);
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});

describe("GET /metrics without Redis", () => {
  const originalEnv = { ...process.env };
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= unusedDatabase;
    process.env.REDIS_URL = `redis://127.0.0.1:${await freePort()}`;
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
  });

  it("still answers, with queue_up 0 and no queue depth series", async () => {
    const started = Date.now();
    const { text } = await request(app.getHttpServer()).get("/metrics").expect(200);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(sample(text, "hookline_queue_up")).toBe(0);
    expect(text).not.toMatch(/^hookline_queue_jobs\{/m);
  }, 15_000);
});

describe("GET /metrics with METRICS_TOKEN", () => {
  const originalEnv = { ...process.env };
  const token = `metrics-${randomUUID()}`;
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= unusedDatabase;
    process.env.METRICS_TOKEN = token;
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
    process.env = originalEnv;
  });

  it("refuses scrapes without the token", async () => {
    await request(app.getHttpServer()).get("/metrics").expect(401);
  });

  it("refuses a wrong token, and project API keys don't count", async () => {
    await request(app.getHttpServer())
      .get("/metrics")
      .set("Authorization", `Bearer ${token}x`)
      .expect(401);
    await request(app.getHttpServer())
      .get("/metrics")
      .set("Authorization", "Bearer hl_live_not-the-metrics-token")
      .expect(401);
  });

  it("serves metrics with the right token", async () => {
    const res = await request(app.getHttpServer())
      .get("/metrics")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.text).toContain("hookline_queue_up");
  });
});
