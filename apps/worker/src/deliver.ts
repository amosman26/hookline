import {
  deliveries,
  deliveryAttempts,
  endpoints,
  events,
  type Database,
  type Endpoint,
  type Event,
} from "@hookline/db";
import { sign } from "@hookline/signing";
import { activeSpan, inSpan, SpanKind, SpanStatusCode } from "@hookline/telemetry";
import { and, eq, sql } from "drizzle-orm";
import {
  backoffDelay,
  classifyAttempt,
  MAX_ATTEMPTS,
  nextRetryDelay,
  parseRetryAfter,
  type AttemptVerdict,
} from "./retry";
import { send as defaultSend, type SendResult, type WebhookRequest } from "./send";

export const USER_AGENT = "Hookline/0.2";

/**
 * What one run of a delivery job did. `retrying` means the attempt failed in
 * a way worth trying again: the delivery stays `pending` and the caller
 * should run it again after `retryInMs`. `dead` means it kept failing in a
 * retryable way until it ran out of attempts: it is dead-lettered and waits
 * for someone to replay it.
 */
export type DeliveryResult =
  | { outcome: "succeeded" | "failed" | "dead" | "skipped" }
  | { outcome: "retrying"; retryInMs: number };

export type DeliveryOutcome = DeliveryResult["outcome"];

/** One attempt deliver() made and recorded, as reported to `onAttempt`. */
export interface RecordedAttempt {
  outcome: Exclude<DeliveryOutcome, "skipped">;
  /** False when nothing was sent because the endpoint is disabled. */
  sent: boolean;
  /** How long the webhook request took; 0 when nothing was sent. */
  durationMs: number;
  /** When the API accepted the event, by Postgres's clock. */
  eventCreatedAt: Date;
}

export interface DeliverOptions {
  /** Swappable for tests; defaults to a real HTTP POST. */
  send?: (request: WebhookRequest) => Promise<SendResult>;
  /** Signing time in Unix seconds; defaults to now. */
  now?: () => number;
  /**
   * Wait in milliseconds after the given failed attempt of the current chain
   * (1-based, so a replay starts backing off from the base again). Defaults
   * to exponential backoff with full jitter (backoffDelay); tests use a short
   * fixed one. Retry-After can still lengthen it.
   */
  retryDelay?: (attemptNumber: number) => number;
  /**
   * Called once an attempt is recorded (never for a skipped run), for
   * metrics. It must not throw; if it does, the error is logged and the
   * delivery carries on, since the attempt is already committed.
   */
  onAttempt?: (attempt: RecordedAttempt) => void;
}

/**
 * Where a pending delivery stands after the given attempt of its current
 * chain (1-based; a replay starts a new chain at 1).
 */
export function statusAfter(
  verdict: AttemptVerdict,
  chainAttempt: number,
): "succeeded" | "pending" | "failed" | "dead" {
  if (verdict === "success") return "succeeded";
  if (verdict === "permanent") return "failed";
  return chainAttempt < MAX_ATTEMPTS ? "pending" : "dead";
}

/** The JSON body every endpoint receives. */
export function webhookBody(event: Event): string {
  return JSON.stringify({
    id: event.id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    data: event.payload,
  });
}

/**
 * The secrets a delivery is signed with: the current one, then the one it
 * replaced while the rotation overlap lasts. `previousActive` says whether
 * the overlap is still running; deliver() asks Postgres, so the API and the
 * worker agree on one clock.
 */
export function signingSecrets(endpoint: Endpoint, previousActive: boolean): string[] {
  return previousActive && endpoint.previousSecret !== null
    ? [endpoint.secret, endpoint.previousSecret]
    : [endpoint.secret];
}

/**
 * The signed request for one event and endpoint. Hookline-Id is the event id,
 * so it stays the same on every attempt and receivers can use it to drop
 * duplicates (delivery is at-least-once). During a secret rotation pass both
 * secrets (see signingSecrets): the header then carries one `v1=` signature
 * for each, and receivers on either secret keep verifying.
 */
export function webhookRequest(
  event: Event,
  endpoint: Endpoint,
  timestamp?: number,
  secrets: readonly string[] = [endpoint.secret],
): WebhookRequest {
  const body = webhookBody(event);
  const signed = sign({ id: event.id, body, secret: secrets, timestamp });
  return {
    url: endpoint.url,
    headers: { "content-type": "application/json", "user-agent": USER_AGENT, ...signed },
    body,
  };
}

/**
 * The webhook POST as a CLIENT span. Only the scheme, host and port of the
 * endpoint URL are recorded: its path and query are the customer's and may
 * hold a token. send() never throws; a network error or timeout is in
 * `result.error`. Any status from 400 up marks the span as failed.
 */
function tracedSend(
  send: (request: WebhookRequest) => Promise<SendResult>,
  request: WebhookRequest,
): Promise<SendResult> {
  const url = URL.canParse(request.url) ? new URL(request.url) : undefined;
  const port = url ? Number(url.port || (url.protocol === "https:" ? 443 : 80)) : undefined;
  return inSpan(
    "POST",
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "http.request.method": "POST",
        ...(url
          ? {
              "url.scheme": url.protocol.replace(/:$/, ""),
              "server.address": url.hostname,
              "server.port": port,
            }
          : {}),
      },
    },
    async (span) => {
      const result = await send(request);
      if (result.statusCode !== null) {
        span.setAttribute("http.response.status_code", result.statusCode);
      }
      if (result.error !== null || result.statusCode === null || result.statusCode >= 400) {
        span.setAttribute("error.type", result.statusCode?.toString() ?? "network");
        span.setStatus({
          code: SpanStatusCode.ERROR,
          ...(result.error !== null ? { message: result.error } : {}),
        });
      }
      return result;
    },
  );
}

/**
 * Makes one attempt at a delivery and records it. Safe to run twice for the
 * same delivery: anything no longer `pending` is skipped, and the attempt is
 * only recorded if the delivery is still where it was when we read it.
 *
 * A 2xx is `succeeded`. A failure worth retrying (see classifyAttempt) keeps
 * the delivery `pending` and returns `retrying` with the wait, until the
 * delivery has had MAX_ATTEMPTS in its current chain; then it is `dead`
 * (dead-lettered). A replay starts a new chain with a full budget. Any other
 * failure, and a disabled endpoint, is `failed` straight away: `failed` means
 * the receiver refused it, `dead` means we gave up waiting for the receiver.
 */
export async function deliver(
  db: Database,
  deliveryId: string,
  options: DeliverOptions = {},
): Promise<DeliveryResult> {
  const [row] = await db
    .select({
      delivery: deliveries,
      event: events,
      endpoint: endpoints,
      previousSecretActive: sql<boolean>`coalesce(${endpoints.previousSecretExpiresAt} > now(), false)`,
    })
    .from(deliveries)
    .innerJoin(events, eq(events.id, deliveries.eventId))
    .innerJoin(endpoints, eq(endpoints.id, deliveries.endpointId))
    .where(eq(deliveries.id, deliveryId));

  // Deleted with its endpoint or project, or already finished.
  if (!row || row.delivery.status !== "pending") return { outcome: "skipped" };

  const attemptNumber = row.delivery.attemptCount + 1;
  const chainAttempt = attemptNumber - row.delivery.chainStart;
  activeSpan()?.setAttributes({
    "hookline.event.id": row.event.id,
    "hookline.event.type": row.event.type,
    "hookline.endpoint.id": row.endpoint.id,
    "hookline.delivery.attempt": attemptNumber,
    "hookline.delivery.chain_attempt": chainAttempt,
  });

  const enabled = row.endpoint.enabled;
  const result: SendResult = enabled
    ? await tracedSend(
        options.send ?? defaultSend,
        webhookRequest(
          row.event,
          row.endpoint,
          options.now?.(),
          signingSecrets(row.endpoint, row.previousSecretActive),
        ),
      )
    : {
        statusCode: null,
        durationMs: 0,
        responseBody: null,
        error: "endpoint is disabled",
        retryAfter: null,
      };

  // A disabled endpoint stays disabled until someone acts, so don't wait on it.
  const verdict: AttemptVerdict = enabled ? classifyAttempt(result.statusCode) : "permanent";
  const status = statusAfter(verdict, chainAttempt);

  const recorded = await db.transaction(async (tx) => {
    // Compare-and-set on attempt_count: if another run got here first, its
    // result stands and this one is dropped.
    const updated = await tx
      .update(deliveries)
      .set({ status, attemptCount: attemptNumber, updatedAt: new Date() })
      .where(
        and(
          eq(deliveries.id, deliveryId),
          eq(deliveries.status, "pending"),
          eq(deliveries.attemptCount, row.delivery.attemptCount),
        ),
      )
      .returning({ id: deliveries.id });
    if (updated.length === 0) return false;

    await tx.insert(deliveryAttempts).values({
      deliveryId,
      attemptNumber,
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      responseBody: result.responseBody,
      error: result.error,
    });
    return true;
  });

  if (!recorded) return { outcome: "skipped" };
  report(options.onAttempt, {
    outcome: status === "pending" ? "retrying" : status,
    sent: enabled,
    durationMs: result.durationMs,
    eventCreatedAt: row.event.createdAt,
  });
  if (status !== "pending") return { outcome: status };

  const policyDelay = (options.retryDelay ?? backoffDelay)(chainAttempt);
  const retryAfter = parseRetryAfter(result.retryAfter, Date.now());
  return { outcome: "retrying", retryInMs: nextRetryDelay(policyDelay, retryAfter) };
}

function report(onAttempt: DeliverOptions["onAttempt"], attempt: RecordedAttempt): void {
  if (!onAttempt) return;
  try {
    onAttempt(attempt);
  } catch (error) {
    console.error(`onAttempt failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
