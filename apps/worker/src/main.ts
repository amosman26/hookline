import { createDb } from "@hookline/db";
import {
  DELIVERY_QUEUE,
  queuePrefix,
  redisConnection,
  type DeliveryJobData,
} from "@hookline/queue";
import { shutdownTracing, startTracing } from "@hookline/telemetry";
import { Queue } from "bullmq";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { retentionDaysFromEnv, startPartitionMaintenance } from "./maintenance";
import {
  metricsPortFromEnv,
  metricsTokenFromEnv,
  startMetricsServer,
  WorkerMetrics,
  type MetricsServer,
} from "./metrics";
import { enqueuePending } from "./sweep";
import { createDeliveryWorker } from "./worker";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function concurrencyFromEnv(): number {
  const raw = process.env.WORKER_CONCURRENCY ?? "10";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`WORKER_CONCURRENCY must be a positive integer, got "${raw}"`);
  }
  return value;
}

/** This package's version, for the service.version resource attribute. */
function version(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  // Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
  const tracing = startTracing({ serviceName: "hookline-worker", serviceVersion: version() });
  const { db, pool } = createDb(required("DATABASE_URL"));
  const connection = redisConnection(required("REDIS_URL"));
  const concurrency = concurrencyFromEnv();
  const retentionDays = retentionDaysFromEnv();
  const metricsPort = metricsPortFromEnv();
  const metricsToken = metricsTokenFromEnv();

  const prefix = queuePrefix();

  // Creates this month's attempt partition (and the next ones) before any
  // delivery runs, then repeats every few hours. Several workers may do this
  // at once; Postgres serialises it.
  const maintenance = startPartitionMaintenance({ db, retentionDays });
  await maintenance.firstRun;

  const queue = new Queue<DeliveryJobData>(DELIVERY_QUEUE, {
    connection,
    ...(prefix ? { prefix } : {}),
  });
  // Off unless METRICS_PORT is set; the API already exports queue depth, this
  // adds what only the worker sees: how long attempts and deliveries take.
  let metrics: WorkerMetrics | undefined;
  let metricsServer: MetricsServer | undefined;
  if (metricsPort !== null) {
    metrics = new WorkerMetrics();
    metricsServer = await startMetricsServer({ metrics, port: metricsPort, token: metricsToken });
  }

  const worker = createDeliveryWorker({
    db,
    connection,
    concurrency,
    prefix,
    ...(metrics ? { onAttempt: metrics.observeAttempt } : {}),
  });

  worker.on("completed", (job, outcome) => {
    const line = `delivery ${job.data.deliveryId}: ${outcome}`;
    // Dead-lettered work needs a person (or a replay), so make it stand out.
    if (outcome === "dead") console.warn(`${line} (out of retries, dead-lettered)`);
    else console.log(line);
  });
  worker.on("failed", (job, error) => {
    console.error(`delivery ${job?.data.deliveryId ?? "?"}: job failed: ${error.message}`);
  });
  worker.on("error", (error) => console.error(`worker error: ${error.message}`));

  const pending = await enqueuePending(db, queue);
  console.log(
    `worker started (concurrency ${concurrency}); ${pending} pending deliveries queued; ` +
      (retentionDays === null
        ? "delivery attempts are kept forever"
        : `delivery attempts are kept for ${retentionDays} days`) +
      (tracing.enabled ? "; OpenTelemetry tracing is on" : "") +
      (metricsServer ? `; metrics on port ${metricsServer.port}` : ""),
  );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, finishing in-flight deliveries`);
    // close() waits for running jobs, so no attempt is cut off half-recorded.
    await worker.close();
    await maintenance.stop();
    // After the worker, so the last attempts can still be scraped until then.
    await metricsServer?.close();
    await queue.close();
    await pool.end();
    // Last, so spans from the final deliveries are flushed too.
    await shutdownTracing();
  };
  process.once("SIGINT", (s) => void stop(s));
  process.once("SIGTERM", (s) => void stop(s));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
