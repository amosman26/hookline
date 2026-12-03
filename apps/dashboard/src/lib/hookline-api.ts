export interface Project {
  id: string;
  name: string;
  createdAt: string;
}

export interface Endpoint {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  enabled: boolean;
  createdAt: string;
}

/** Delivery counts for one endpoint over the stats window (GET /v1/endpoints/stats). */
export interface DeliveryStats {
  pending: number;
  succeeded: number;
  failed: number;
  dead: number;
  /** succeeded / (succeeded + failed + dead); null while nothing has finished. */
  successRate: number | null;
}

export interface EndpointOverview {
  windowHours: number;
  endpoints: (Endpoint & { stats: DeliveryStats })[];
}

export type DeliveryStatus = "pending" | "succeeded" | "failed" | "dead";

/** One row of GET /v1/deliveries. */
export interface DeliverySummary {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  status: DeliveryStatus;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One HTTP request the worker made for a delivery. */
export interface Attempt {
  attemptNumber: number;
  /** Null when no response arrived; `error` says why. */
  statusCode: number | null;
  durationMs: number;
  /** The first 4 KB of the response body. */
  responseBody: string | null;
  error: string | null;
  attemptedAt: string;
}

/** GET /v1/deliveries/:id */
export interface DeliveryDetail extends DeliverySummary {
  endpointUrl: string;
  /** The JSON body sent on every attempt. */
  requestBody: string;
  attempts: Attempt[];
}

export interface EndpointDeliveries {
  endpoint: Endpoint;
  deliveries: DeliverySummary[];
}

type Failure = { status: "unauthorized" } | { status: "unavailable"; reason: string };
type NotFound = { status: "not_found" };

export type ProjectResult = { status: "ok"; project: Project } | Failure;
export type EndpointOverviewResult = { status: "ok"; overview: EndpointOverview } | Failure;
export type EndpointDeliveriesResult =
  { status: "ok"; result: EndpointDeliveries } | NotFound | Failure;
export type DeliveryDetailResult = { status: "ok"; delivery: DeliveryDetail } | NotFound | Failure;

/** The part of POST /v1/deliveries/:id/replay's answer the dashboard uses. */
export interface ReplayedDelivery {
  id: string;
  status: DeliveryStatus;
  attemptCount: number;
}

export type ReplayResult =
  | { status: "ok"; delivery: ReplayedDelivery }
  | { status: "conflict"; reason: string }
  | NotFound
  | Failure;

export interface ApiOptions {
  baseUrl: string;
  /** Gives up after this long; the dashboard should not hang on a slow API. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

type JsonResult<T> = { status: "ok"; body: T } | NotFound | Failure;

/** For routes where a 404 means the API is not the one we expect. */
function notFoundAsUnavailable<T>(result: JsonResult<T>): { status: "ok"; body: T } | Failure {
  return result.status === "not_found" ? { status: "unavailable", reason: "HTTP 404" } : result;
}

/**
 * GET `path` with the key and check the body's shape. Never throws: 401 is
 * unauthorized, 404 is not_found, and anything else that isn't a 200 with the
 * expected body (timeout, network error, other status, bad JSON) is
 * unavailable.
 */
async function getJson<T>(
  path: string,
  apiKey: string,
  options: ApiOptions,
  isExpected: (body: unknown) => body is T,
): Promise<JsonResult<T>> {
  const sent = await send("GET", path, apiKey, options);
  if (sent.status !== "sent") return sent;
  const { response } = sent;

  if (response.status === 401) return { status: "unauthorized" };
  if (response.status === 404) return { status: "not_found" };
  if (!response.ok) return { status: "unavailable", reason: `HTTP ${response.status}` };
  return readExpected(response, isExpected);
}

/** Makes the request; only a timeout or network error is a failure here. */
async function send(
  method: "GET" | "POST",
  path: string,
  apiKey: string,
  options: ApiOptions,
): Promise<{ status: "sent"; response: Response } | { status: "unavailable"; reason: string }> {
  const { baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetch = globalThis.fetch } = options;
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: "sent", response };
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    return { status: "unavailable", reason: timedOut ? "timeout" : "network error" };
  }
}

async function readExpected<T>(
  response: Response,
  isExpected: (body: unknown) => body is T,
): Promise<{ status: "ok"; body: T } | { status: "unavailable"; reason: string }> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: "unavailable", reason: "invalid JSON" };
  }
  if (!isExpected(body)) return { status: "unavailable", reason: "unexpected response" };
  return { status: "ok", body };
}

/**
 * GET /v1/project with the given key. This is how the dashboard checks a key
 * at sign-in and on every page load: a revoked key stops working at once.
 */
export async function fetchProject(apiKey: string, options: ApiOptions): Promise<ProjectResult> {
  const result = notFoundAsUnavailable(await getJson("/v1/project", apiKey, options, isProject));
  if (result.status !== "ok") return result;
  const { id, name, createdAt } = result.body;
  return { status: "ok", project: { id, name, createdAt } };
}

/**
 * The project's endpoints with their delivery stats for the last
 * `windowHours`: GET /v1/endpoints and GET /v1/endpoints/stats in parallel,
 * joined by endpoint id. An endpoint created between the two reads has no
 * stats row yet and gets zeros.
 */
export async function fetchEndpointOverview(
  apiKey: string,
  options: ApiOptions & { windowHours?: number },
): Promise<EndpointOverviewResult> {
  const { windowHours = 24, ...rest } = options;
  const [listResult, statsResult] = await Promise.all([
    getJson("/v1/endpoints", apiKey, rest, isEndpointList),
    getJson(`/v1/endpoints/stats?windowHours=${windowHours}`, apiKey, rest, isStatsList),
  ]);
  const list = notFoundAsUnavailable(listResult);
  const stats = notFoundAsUnavailable(statsResult);
  if (list.status === "unauthorized" || stats.status === "unauthorized") {
    return { status: "unauthorized" };
  }
  if (list.status !== "ok") return list;
  if (stats.status !== "ok") return stats;

  const byEndpoint = new Map(stats.body.data.map((row) => [row.endpointId, row]));
  return {
    status: "ok",
    overview: {
      windowHours: stats.body.windowHours,
      endpoints: list.body.data.map((endpoint) => {
        const row = byEndpoint.get(endpoint.id);
        return {
          id: endpoint.id,
          url: endpoint.url,
          description: endpoint.description,
          eventTypes: endpoint.eventTypes,
          enabled: endpoint.enabled,
          createdAt: endpoint.createdAt,
          stats: row
            ? {
                pending: row.pending,
                succeeded: row.succeeded,
                failed: row.failed,
                dead: row.dead,
                successRate: row.successRate,
              }
            : { pending: 0, succeeded: 0, failed: 0, dead: 0, successRate: null },
        };
      }),
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An endpoint and its most recent deliveries, newest first:
 * GET /v1/endpoints/:id and GET /v1/deliveries?endpointId= in parallel. An id
 * that isn't a UUID is not_found without asking the API.
 */
export async function fetchEndpointDeliveries(
  apiKey: string,
  endpointId: string,
  options: ApiOptions & { limit?: number },
): Promise<EndpointDeliveriesResult> {
  if (!UUID_PATTERN.test(endpointId)) return { status: "not_found" };
  const { limit = 50, ...rest } = options;
  const [endpoint, list] = await Promise.all([
    getJson(`/v1/endpoints/${endpointId}`, apiKey, rest, isEndpoint),
    getJson(
      `/v1/deliveries?endpointId=${endpointId}&limit=${limit}`,
      apiKey,
      rest,
      isDeliverySummaryList,
    ),
  ]);
  if (endpoint.status === "unauthorized" || list.status === "unauthorized") {
    return { status: "unauthorized" };
  }
  if (endpoint.status !== "ok") return endpoint;
  if (list.status !== "ok") return list;
  const { id, url, description, eventTypes, enabled, createdAt } = endpoint.body;
  return {
    status: "ok",
    result: {
      endpoint: { id, url, description, eventTypes, enabled, createdAt },
      deliveries: list.body.data.map(pickSummary),
    },
  };
}

/** One delivery with its request body and every attempt, oldest first. */
export async function fetchDeliveryDetail(
  apiKey: string,
  deliveryId: string,
  options: ApiOptions,
): Promise<DeliveryDetailResult> {
  if (!UUID_PATTERN.test(deliveryId)) return { status: "not_found" };
  const result = await getJson(`/v1/deliveries/${deliveryId}`, apiKey, options, isDeliveryDetail);
  if (result.status !== "ok") return result;
  const { body } = result;
  return {
    status: "ok",
    delivery: {
      ...pickSummary(body),
      endpointUrl: body.endpointUrl,
      requestBody: body.requestBody,
      attempts: body.attempts.map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        statusCode: attempt.statusCode,
        durationMs: attempt.durationMs,
        responseBody: attempt.responseBody,
        error: attempt.error,
        attemptedAt: attempt.attemptedAt,
      })),
    },
  };
}

/**
 * POST /v1/deliveries/:id/replay. The API answers 202 once the delivery is
 * pending and queued again, and 409 with a reason when it can't be replayed
 * (it isn't failed or dead, or its endpoint is disabled).
 */
export async function replayDelivery(
  apiKey: string,
  deliveryId: string,
  options: ApiOptions,
): Promise<ReplayResult> {
  if (!UUID_PATTERN.test(deliveryId)) return { status: "not_found" };
  const sent = await send("POST", `/v1/deliveries/${deliveryId}/replay`, apiKey, options);
  if (sent.status !== "sent") return sent;
  const { response } = sent;

  if (response.status === 401) return { status: "unauthorized" };
  if (response.status === 404) return { status: "not_found" };
  if (response.status === 409) {
    const read = await readExpected(response, isErrorBody);
    const reason = read.status === "ok" ? errorMessage(read.body) : null;
    return { status: "conflict", reason: reason ?? "the delivery can't be replayed right now" };
  }
  if (response.status !== 202) return { status: "unavailable", reason: `HTTP ${response.status}` };

  const read = await readExpected(response, isReplayed);
  if (read.status !== "ok") return read;
  const { id, status, attemptCount } = read.body;
  return { status: "ok", delivery: { id, status, attemptCount } };
}

function isReplayed(value: unknown): value is ReplayedDelivery {
  if (!isRecord(value)) return false;
  const { id, status, attemptCount } = value;
  return typeof id === "string" && DELIVERY_STATUSES.includes(status) && isCount(attemptCount);
}

/** Nest error bodies carry `message` as a string or a list of strings. */
function isErrorBody(value: unknown): value is { message: string | string[] } {
  if (!isRecord(value)) return false;
  const { message } = value;
  return (
    typeof message === "string" ||
    (Array.isArray(message) && message.every((part) => typeof part === "string"))
  );
}

function errorMessage({ message }: { message: string | string[] }): string | null {
  const text = Array.isArray(message) ? message.join("; ") : message;
  return text.trim() === "" ? null : text;
}

function pickSummary(delivery: DeliverySummary): DeliverySummary {
  const { id, eventId, eventType, endpointId, status, attemptCount, createdAt, updatedAt } =
    delivery;
  return { id, eventId, eventType, endpointId, status, attemptCount, createdAt, updatedAt };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProject(value: unknown): value is Project {
  if (!isRecord(value)) return false;
  const { id, name, createdAt } = value;
  return typeof id === "string" && typeof name === "string" && typeof createdAt === "string";
}

function isEndpoint(value: unknown): value is Endpoint {
  if (!isRecord(value)) return false;
  const { id, url, description, eventTypes, enabled, createdAt } = value;
  return (
    typeof id === "string" &&
    typeof url === "string" &&
    (description === null || typeof description === "string") &&
    Array.isArray(eventTypes) &&
    eventTypes.every((type) => typeof type === "string") &&
    typeof enabled === "boolean" &&
    typeof createdAt === "string"
  );
}

function isEndpointList(value: unknown): value is { data: Endpoint[] } {
  return isRecord(value) && Array.isArray(value.data) && value.data.every(isEndpoint);
}

type StatsRow = DeliveryStats & { endpointId: string };

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStatsRow(value: unknown): value is StatsRow {
  if (!isRecord(value)) return false;
  const { endpointId, pending, succeeded, failed, dead, successRate } = value;
  return (
    typeof endpointId === "string" &&
    isCount(pending) &&
    isCount(succeeded) &&
    isCount(failed) &&
    isCount(dead) &&
    (successRate === null ||
      (typeof successRate === "number" && successRate >= 0 && successRate <= 1))
  );
}

function isStatsList(value: unknown): value is { windowHours: number; data: StatsRow[] } {
  return (
    isRecord(value) &&
    isCount(value.windowHours) &&
    Array.isArray(value.data) &&
    value.data.every(isStatsRow)
  );
}

const DELIVERY_STATUSES: readonly unknown[] = ["pending", "succeeded", "failed", "dead"];

function isDeliverySummary(value: unknown): value is DeliverySummary {
  if (!isRecord(value)) return false;
  const { id, eventId, eventType, endpointId, status, attemptCount, createdAt, updatedAt } = value;
  return (
    typeof id === "string" &&
    typeof eventId === "string" &&
    typeof eventType === "string" &&
    typeof endpointId === "string" &&
    DELIVERY_STATUSES.includes(status) &&
    isCount(attemptCount) &&
    typeof createdAt === "string" &&
    typeof updatedAt === "string"
  );
}

function isDeliverySummaryList(value: unknown): value is { data: DeliverySummary[] } {
  return isRecord(value) && Array.isArray(value.data) && value.data.every(isDeliverySummary);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isAttempt(value: unknown): value is Attempt {
  if (!isRecord(value)) return false;
  const { attemptNumber, statusCode, durationMs, responseBody, error, attemptedAt } = value;
  return (
    isCount(attemptNumber) &&
    (statusCode === null || isCount(statusCode)) &&
    isCount(durationMs) &&
    isStringOrNull(responseBody) &&
    isStringOrNull(error) &&
    typeof attemptedAt === "string"
  );
}

function isDeliveryDetail(value: unknown): value is DeliveryDetail {
  return (
    isDeliverySummary(value) &&
    isRecord(value) &&
    typeof value.endpointUrl === "string" &&
    typeof value.requestBody === "string" &&
    Array.isArray(value.attempts) &&
    value.attempts.every(isAttempt)
  );
}
