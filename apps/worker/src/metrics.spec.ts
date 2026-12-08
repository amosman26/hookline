import type { RecordedAttempt } from "./deliver";
import {
  metricsPortFromEnv,
  metricsTokenFromEnv,
  startMetricsServer,
  WorkerMetrics,
  type MetricsServer,
} from "./metrics";

const NOW = Date.parse("2026-12-08T12:00:00Z");

function attempt(overrides: Partial<RecordedAttempt> = {}): RecordedAttempt {
  return {
    outcome: "succeeded",
    sent: true,
    durationMs: 120,
    eventCreatedAt: new Date(NOW - 2_000),
    ...overrides,
  };
}

/** The value of one sample line in the exposition text, or undefined. */
function sample(text: string, series: string): number | undefined {
  const line = text.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

describe("WorkerMetrics", () => {
  it("times sent attempts by outcome", async () => {
    const metrics = new WorkerMetrics(() => NOW);
    metrics.observeAttempt(attempt({ outcome: "retrying", durationMs: 40 }));
    metrics.observeAttempt(attempt({ outcome: "succeeded", durationMs: 120 }));
    metrics.observeAttempt(attempt({ outcome: "succeeded", durationMs: 3_000 }));

    const text = await metrics.registry.metrics();
    const name = "hookline_delivery_attempt_duration_seconds";
    expect(sample(text, `${name}_count{outcome="succeeded"}`)).toBe(2);
    expect(sample(text, `${name}_sum{outcome="succeeded"}`)).toBeCloseTo(3.12);
    expect(sample(text, `${name}_bucket{le="0.25",outcome="succeeded"}`)).toBe(1);
    expect(sample(text, `${name}_count{outcome="retrying"}`)).toBe(1);
    expect(sample(text, `${name}_bucket{le="0.05",outcome="retrying"}`)).toBe(1);
  });

  it("leaves attempts that sent nothing out of the request timings", async () => {
    const metrics = new WorkerMetrics(() => NOW);
    metrics.observeAttempt(attempt({ outcome: "failed", sent: false, durationMs: 0 }));

    const text = await metrics.registry.metrics();
    expect(text).not.toContain('outcome="failed"');
  });

  it("measures event-to-success latency on successes only", async () => {
    const metrics = new WorkerMetrics(() => NOW);
    metrics.observeAttempt(attempt({ outcome: "retrying" }));
    metrics.observeAttempt(attempt({ outcome: "dead" }));
    metrics.observeAttempt(
      attempt({ outcome: "succeeded", eventCreatedAt: new Date(NOW - 90_000) }),
    );

    const text = await metrics.registry.metrics();
    expect(sample(text, "hookline_delivery_latency_seconds_count")).toBe(1);
    expect(sample(text, "hookline_delivery_latency_seconds_sum")).toBe(90);
    expect(sample(text, 'hookline_delivery_latency_seconds_bucket{le="60"}')).toBe(0);
    expect(sample(text, 'hookline_delivery_latency_seconds_bucket{le="300"}')).toBe(1);
  });

  it("never reports a negative latency when the clocks disagree", async () => {
    const metrics = new WorkerMetrics(() => NOW);
    metrics.observeAttempt(attempt({ eventCreatedAt: new Date(NOW + 500) }));

    const text = await metrics.registry.metrics();
    expect(sample(text, "hookline_delivery_latency_seconds_sum")).toBe(0);
  });

  it("includes the standard process metrics", async () => {
    const text = await new WorkerMetrics().registry.metrics();
    expect(text).toContain("process_cpu_seconds_total");
  });
});

describe("metricsPortFromEnv", () => {
  it("is off when unset or empty", () => {
    expect(metricsPortFromEnv({})).toBeNull();
    expect(metricsPortFromEnv({ METRICS_PORT: "" })).toBeNull();
  });

  it("reads a port number", () => {
    expect(metricsPortFromEnv({ METRICS_PORT: "9464" })).toBe(9464);
  });

  it.each(["0", "65536", "-1", "9464.5", " 9464", "abc"])("refuses %p", (value) => {
    expect(() => metricsPortFromEnv({ METRICS_PORT: value })).toThrow(/METRICS_PORT/);
  });
});

describe("metricsTokenFromEnv", () => {
  it("is open when unset or empty", () => {
    expect(metricsTokenFromEnv({})).toBeNull();
    expect(metricsTokenFromEnv({ METRICS_TOKEN: "" })).toBeNull();
  });

  it("accepts a token of 16 characters or more", () => {
    expect(metricsTokenFromEnv({ METRICS_TOKEN: "a".repeat(16) })).toBe("a".repeat(16));
  });

  it.each(["short", ` ${"a".repeat(20)}`, `${"a".repeat(20)} `])("refuses %p", (value) => {
    expect(() => metricsTokenFromEnv({ METRICS_TOKEN: value })).toThrow(/METRICS_TOKEN/);
  });
});

describe("startMetricsServer", () => {
  const TOKEN = "scrape-token-0123456789";
  let server: MetricsServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function start(token: string | null) {
    const metrics = new WorkerMetrics(() => NOW);
    metrics.observeAttempt(attempt());
    server = await startMetricsServer({ metrics, port: 0, host: "127.0.0.1", token });
    return `http://127.0.0.1:${server.port}`;
  }

  it("serves the exposition text on GET /metrics", async () => {
    const base = await start(null);

    const response = await fetch(`${base}/metrics`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("hookline_delivery_latency_seconds_count 1");
  });

  it("answers 404 for any other path and 405 for other methods", async () => {
    const base = await start(null);

    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/metrics/x`)).status).toBe(404);
    const post = await fetch(`${base}/metrics`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("asks for the Bearer token when one is set", async () => {
    const base = await start(TOKEN);

    const missing = await fetch(`${base}/metrics`);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Bearer realm="metrics"');
    const wrong = await fetch(`${base}/metrics`, {
      headers: { authorization: "Bearer not-the-token-at-all" },
    });
    expect(wrong.status).toBe(401);
    const right = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(right.status).toBe(200);
  });

  it("closes even while a scraper holds a keep-alive connection", async () => {
    const base = await start(null);
    await fetch(`${base}/metrics`, { headers: { connection: "keep-alive" } });

    await expect(server?.close()).resolves.toBeUndefined();
    server = undefined;
  });
});
