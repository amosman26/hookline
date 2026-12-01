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

type Failure = { status: "unauthorized" } | { status: "unavailable"; reason: string };

export type ProjectResult = { status: "ok"; project: Project } | Failure;
export type EndpointOverviewResult = { status: "ok"; overview: EndpointOverview } | Failure;

export interface ApiOptions {
  baseUrl: string;
  /** Gives up after this long; the dashboard should not hang on a slow API. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

type JsonResult<T> = { status: "ok"; body: T } | Failure;

/**
 * GET `path` with the key and check the body's shape. Never throws: 401 is
 * unauthorized, and anything else that isn't a 200 with the expected body
 * (timeout, network error, other status, bad JSON) is unavailable.
 */
async function getJson<T>(
  path: string,
  apiKey: string,
  options: ApiOptions,
  isExpected: (body: unknown) => body is T,
): Promise<JsonResult<T>> {
  const { baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetch = globalThis.fetch } = options;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    return { status: "unavailable", reason: timedOut ? "timeout" : "network error" };
  }

  if (response.status === 401) return { status: "unauthorized" };
  if (!response.ok) return { status: "unavailable", reason: `HTTP ${response.status}` };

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
  const result = await getJson("/v1/project", apiKey, options, isProject);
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
  const [list, stats] = await Promise.all([
    getJson("/v1/endpoints", apiKey, rest, isEndpointList),
    getJson(`/v1/endpoints/stats?windowHours=${windowHours}`, apiKey, rest, isStatsList),
  ]);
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
