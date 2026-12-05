import { Injectable } from "@nestjs/common";
import { collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";
import { DeliveryQueue, QUEUE_JOB_STATES } from "../queue/delivery-queue";

/** Seconds. Ingestion should land in the low buckets; 10 s means trouble. */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Route label for requests no handler matched, so 404 probes can't add series. */
export const UNMATCHED_ROUTE = "(unmatched)";

export interface RequestObservation {
  method: string;
  /** The route template (/v1/deliveries/:id), never the raw path. */
  route: string | undefined;
  statusCode: number;
  durationSeconds: number;
}

/**
 * The API's Prometheus metrics. Each instance owns its registry rather than
 * prom-client's global one, so tests can build the app many times in one
 * process without "already registered" errors.
 *
 * Queue depth is read from Redis on every scrape instead of being tracked
 * as jobs come and go: the worker, the sweep and retries all move jobs
 * without the API seeing it, and BullMQ's counts are cheap (one LLEN or
 * ZCARD per state).
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  private readonly httpDuration: Histogram<"method" | "route" | "status_code">;
  /** The queue counts for the scrape in progress, shared by its gauges. */
  private scrapeCounts: ReturnType<DeliveryQueue["jobCounts"]> | undefined;

  constructor(private readonly queue: DeliveryQueue) {
    collectDefaultMetrics({ register: this.registry });

    this.httpDuration = new Histogram({
      name: "hookline_http_request_duration_seconds",
      help: "Time from the API receiving a request to finishing its response.",
      labelNames: ["method", "route", "status_code"],
      buckets: HTTP_DURATION_BUCKETS,
      registers: [this.registry],
    });

    // prom-client collects every metric in parallel, so both gauges share one
    // read per scrape (see render) instead of each asking Redis.
    const counts = () => this.scrapeCounts ?? queue.jobCounts();

    new Gauge({
      name: "hookline_queue_up",
      help: "1 if the delivery queue's counts could be read from Redis during this scrape, else 0.",
      registers: [this.registry],
      async collect() {
        this.set((await counts()) ? 1 : 0);
      },
    });

    new Gauge({
      name: "hookline_queue_jobs",
      help: "Delivery jobs in the queue by state: waiting to run, active (being attempted) or delayed (waiting for a retry).",
      labelNames: ["queue", "state"],
      registers: [this.registry],
      async collect() {
        this.reset();
        const read = await counts();
        // No series at all beats a misleading zero while Redis is down.
        if (!read) return;
        for (const state of QUEUE_JOB_STATES) {
          this.set({ queue: "deliveries", state }, read[state]);
        }
      },
    });
  }

  observeRequest({ method, route, statusCode, durationSeconds }: RequestObservation): void {
    this.httpDuration.observe(
      { method, route: route ?? UNMATCHED_ROUTE, status_code: String(statusCode) },
      durationSeconds,
    );
  }

  /** The exposition text; collect() callbacks (queue counts) run now. */
  async render(): Promise<string> {
    const read = this.queue.jobCounts();
    this.scrapeCounts = read;
    try {
      return await this.registry.metrics();
    } finally {
      // Overlapping scrapes each start their own read; only clear our own.
      if (this.scrapeCounts === read) this.scrapeCounts = undefined;
    }
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
