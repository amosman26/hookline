import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { collectDefaultMetrics, Histogram, Registry } from "prom-client";
import type { RecordedAttempt } from "./deliver";

/**
 * Seconds for one webhook request. The send timeout is 10 s, so the top
 * bucket holds the timeouts.
 */
export const ATTEMPT_DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * Seconds from an event being accepted to its delivery succeeding. A first
 * try lands in the low buckets; the rest are retries, whose backoff runs from
 * seconds up to 6 h between attempts.
 */
export const DELIVERY_LATENCY_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 1800, 3600, 21600, 86400,
];

/**
 * The worker's Prometheus metrics. Like the API's, each instance owns its
 * registry, so tests can create as many as they like.
 */
export class WorkerMetrics {
  readonly registry = new Registry();
  private readonly attemptDuration: Histogram<"outcome">;
  private readonly deliveryLatency: Histogram;

  constructor(private readonly now: () => number = Date.now) {
    collectDefaultMetrics({ register: this.registry });

    this.attemptDuration = new Histogram({
      name: "hookline_delivery_attempt_duration_seconds",
      help: "Time one webhook request took, by what the attempt led to: succeeded, retrying, failed or dead.",
      labelNames: ["outcome"],
      buckets: ATTEMPT_DURATION_BUCKETS,
      registers: [this.registry],
    });

    this.deliveryLatency = new Histogram({
      name: "hookline_delivery_latency_seconds",
      help: "Time from the API accepting an event to one of its deliveries succeeding, queueing and retries included.",
      buckets: DELIVERY_LATENCY_BUCKETS,
      registers: [this.registry],
    });
  }

  /** Pass as deliver()'s `onAttempt`. */
  readonly observeAttempt = (attempt: RecordedAttempt): void => {
    // A disabled endpoint is recorded as an attempt but nothing was sent, so
    // it would only drag the request timings towards zero.
    if (attempt.sent) {
      this.attemptDuration.observe({ outcome: attempt.outcome }, attempt.durationMs / 1000);
    }
    if (attempt.outcome === "succeeded") {
      // created_at comes from Postgres's clock and now from the worker's, so
      // a small skew is possible; never report a negative latency.
      const seconds = (this.now() - attempt.eventCreatedAt.getTime()) / 1000;
      this.deliveryLatency.observe(Math.max(0, seconds));
    }
  };
}

/**
 * METRICS_PORT turns the worker's /metrics listener on. Unset or empty
 * leaves it off: the worker has no other HTTP server, so it only opens a port
 * when asked.
 */
export function metricsPortFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.METRICS_PORT;
  if (raw === undefined || raw === "") return null;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
    throw new Error(`METRICS_PORT must be a port number from 1 to 65535, got "${raw}"`);
  }
  return port;
}

/**
 * The same rule as the API's METRICS_TOKEN, so one scrape config serves both:
 * unset or empty leaves /metrics open; otherwise scrapers must send it as a
 * Bearer token.
 */
export function metricsTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.METRICS_TOKEN;
  if (raw === undefined || raw === "") return null;
  if (raw.trim() !== raw || raw.length < 16) {
    throw new Error("METRICS_TOKEN must be at least 16 characters with no surrounding spaces");
  }
  return raw;
}

export interface MetricsServerOptions {
  metrics: WorkerMetrics;
  /** 0 picks a free port (tests). */
  port: number;
  host?: string;
  token: string | null;
}

export interface MetricsServer {
  /** The port actually listened on. */
  port: number;
  close(): Promise<void>;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function authorised(request: IncomingMessage, expected: Buffer | null): boolean {
  if (!expected) return true;
  const header = request.headers.authorization ?? "";
  const match = /^Bearer (.+)$/.exec(header);
  // Hashing both sides gives equal lengths, which timingSafeEqual needs.
  return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), expected);
}

/** A bare node:http listener serving GET /metrics and nothing else. */
export async function startMetricsServer(options: MetricsServerOptions): Promise<MetricsServer> {
  const { metrics, port, host, token } = options;
  const expected = token === null ? null : digest(token);

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const path = (request.url ?? "/").split("?")[0];
    if (path !== "/metrics") {
      response.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" });
      response.end("method not allowed\n");
      return;
    }
    if (!authorised(request, expected)) {
      response.writeHead(401, {
        "content-type": "text/plain",
        "www-authenticate": 'Bearer realm="metrics"',
      });
      response.end("unauthorised\n");
      return;
    }
    const body = await metrics.registry.metrics();
    response.writeHead(200, {
      "content-type": metrics.registry.contentType,
      "cache-control": "no-store",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error(
        `metrics scrape failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      response.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Scrapers keep connections alive; don't let one hold up shutdown.
        server.closeAllConnections();
      }),
  };
}
