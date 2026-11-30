export interface Project {
  id: string;
  name: string;
  createdAt: string;
}

export type ProjectResult =
  | { status: "ok"; project: Project }
  | { status: "unauthorized" }
  | { status: "unavailable"; reason: string };

export interface ApiOptions {
  baseUrl: string;
  /** Gives up after this long; the dashboard should not hang on a slow API. */
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * GET /v1/project with the given key. This is how the dashboard checks a key
 * at sign-in and on every page load: a revoked key stops working at once.
 * Never throws; anything other than 200 or 401 is reported as unavailable.
 */
export async function fetchProject(apiKey: string, options: ApiOptions): Promise<ProjectResult> {
  const { baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetch = globalThis.fetch } = options;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/project`, {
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
  if (!isProject(body)) return { status: "unavailable", reason: "unexpected response" };
  return { status: "ok", project: { id: body.id, name: body.name, createdAt: body.createdAt } };
}

function isProject(value: unknown): value is Project {
  if (typeof value !== "object" || value === null) return false;
  const { id, name, createdAt } = value as Record<string, unknown>;
  return typeof id === "string" && typeof name === "string" && typeof createdAt === "string";
}
