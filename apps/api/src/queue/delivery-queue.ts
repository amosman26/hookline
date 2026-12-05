import { Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import {
  DELIVER_JOB,
  DELIVERY_QUEUE,
  deliveryJobOptions,
  queuePrefix,
  type DeliveryJobData,
} from "@hookline/queue";
import { inSpan, markFailed, SpanKind, traceCarrier } from "@hookline/telemetry";
import { Queue } from "bullmq";
import { setTimeout as delay } from "node:timers/promises";

/** How long a request waits for Redis before giving up on enqueueing. */
const ENQUEUE_TIMEOUT_MS = 2_000;

/** How long a metrics scrape waits for the queue counts. */
const COUNT_TIMEOUT_MS = 1_000;

/**
 * The states a delivery job can sit in: queued, being attempted, or waiting
 * for its next retry. Finished jobs are removed straight away
 * (deliveryJobOptions), so `completed` and `failed` are always empty and left
 * out, and Hookline never uses priorities or flows. Postgres holds outcomes.
 */
export const QUEUE_JOB_STATES = ["waiting", "active", "delayed"] as const;
export type QueueJobState = (typeof QUEUE_JOB_STATES)[number];

/**
 * Producer side of the delivery queue. The BullMQ queue (and its Redis
 * connection) is created on first use, so the API starts and /health answers
 * without Redis, and routes that never enqueue never connect.
 */
@Injectable()
export class DeliveryQueue implements OnApplicationShutdown {
  private readonly logger = new Logger(DeliveryQueue.name);
  private queue: Queue<DeliveryJobData> | undefined;

  private get(): Queue<DeliveryJobData> {
    if (!this.queue) {
      const url = process.env.REDIS_URL;
      if (!url) throw new Error("REDIS_URL is not set");
      // The default per-request retry limit (unlike the worker's `null`) makes
      // commands fail instead of waiting forever while Redis is down.
      const prefix = queuePrefix();
      this.queue = new Queue<DeliveryJobData>(DELIVERY_QUEUE, {
        connection: { url },
        ...(prefix ? { prefix } : {}),
      });
      this.queue.on("error", (error) => this.logger.warn(`Redis: ${error.message}`));
    }
    return this.queue;
  }

  /**
   * Adds one job per delivery. Never throws: the deliveries are already
   * committed as `pending`, so a failure here only delays them until the
   * worker's start-up sweep enqueues every pending delivery again. Failing
   * the request instead would invite the producer to resend the event.
   */
  async enqueue(deliveryIds: readonly string[]): Promise<void> {
    if (deliveryIds.length === 0) return;
    await inSpan(
      `send ${DELIVERY_QUEUE}`,
      {
        kind: SpanKind.PRODUCER,
        attributes: {
          "messaging.system": "bullmq",
          "messaging.operation.type": "send",
          "messaging.destination.name": DELIVERY_QUEUE,
          "messaging.batch.message_count": deliveryIds.length,
        },
      },
      async (span) => {
        // Each job carries this span's context, so the worker's spans for
        // the delivery join the trace of the request that queued it.
        const trace = traceCarrier();
        const error = await this.add(deliveryIds, trace);
        if (error !== undefined) markFailed(span, error);
      },
    );
  }

  /** Adds the jobs; returns the error instead of throwing (see enqueue). */
  private async add(
    deliveryIds: readonly string[],
    trace: Record<string, string> | undefined,
  ): Promise<unknown> {
    const abort = new AbortController();
    try {
      const added = this.get().addBulk(
        deliveryIds.map((deliveryId) => ({
          name: DELIVER_JOB,
          data: trace ? { deliveryId, trace } : { deliveryId },
          opts: deliveryJobOptions(deliveryId),
        })),
      );
      // If the timeout wins, the add may still land later; job ids are the
      // delivery ids, so that can never create a duplicate.
      added.catch(() => undefined);
      await Promise.race([
        added,
        delay(ENQUEUE_TIMEOUT_MS, undefined, { signal: abort.signal }).then(() => {
          throw new Error(`timed out after ${ENQUEUE_TIMEOUT_MS} ms`);
        }),
      ]);
    } catch (error) {
      this.logger.error(
        `Could not enqueue ${deliveryIds.length} deliveries; they stay pending until the worker sweep`,
        error instanceof Error ? error.stack : String(error),
      );
      return error;
    } finally {
      abort.abort();
    }
    return undefined;
  }

  /**
   * Jobs per state, for the metrics endpoint. Undefined when Redis is
   * unreachable (or REDIS_URL is unset) within the timeout, so a scrape
   * during a Redis outage still answers instead of hanging.
   */
  async jobCounts(
    timeoutMs = COUNT_TIMEOUT_MS,
  ): Promise<Record<QueueJobState, number> | undefined> {
    const abort = new AbortController();
    try {
      const counts = this.get().getJobCounts(...QUEUE_JOB_STATES);
      counts.catch(() => undefined);
      const raw = await Promise.race([
        counts,
        delay(timeoutMs, undefined, { signal: abort.signal }).then(() => {
          throw new Error(`timed out after ${timeoutMs} ms`);
        }),
      ]);
      return Object.fromEntries(
        QUEUE_JOB_STATES.map((state) => [state, raw[state] ?? 0]),
      ) as Record<QueueJobState, number>;
    } catch (error) {
      this.logger.warn(
        `Could not read queue counts: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    } finally {
      abort.abort();
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue?.close();
  }
}
