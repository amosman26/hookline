import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  fetchDeliveryDetail,
  fetchEndpointDeliveries,
  fetchEndpointOverview,
  fetchProject,
  replayDelivery,
} from "./hookline-api";

// A real HTTP server standing in for the API, so the tests exercise fetch,
// headers and timeouts rather than a mock of them.
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
let lastRequest: IncomingMessage | undefined;
let requestedUrls: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    lastRequest = req;
    requestedUrls.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function json(status: number, body: unknown): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

const KEY = `hl_live_${"c".repeat(43)}`;
const project = { id: "0b1c", name: "Acme", createdAt: "2026-11-30T10:00:00.000Z" };

describe("fetchProject", () => {
  it("returns the project for an accepted key", async () => {
    handler = json(200, { ...project, extra: true });
    await expect(fetchProject(KEY, { baseUrl })).resolves.toEqual({ status: "ok", project });
    expect(lastRequest?.method).toBe("GET");
    expect(lastRequest?.url).toBe("/v1/project");
    expect(lastRequest?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("reports 401 as unauthorized", async () => {
    handler = json(401, { message: "Missing or invalid API key", statusCode: 401 });
    await expect(fetchProject(KEY, { baseUrl })).resolves.toEqual({ status: "unauthorized" });
  });

  it("reports other error statuses as unavailable", async () => {
    handler = json(503, { message: "down" });
    await expect(fetchProject(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "HTTP 503",
    });
  });

  it("refuses a body that isn't a project", async () => {
    handler = json(200, { id: 1, name: "Acme" });
    await expect(fetchProject(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
    handler = (_req, res) => res.end("<html>");
    await expect(fetchProject(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "invalid JSON",
    });
  });

  it("gives up on a slow API", async () => {
    handler = () => undefined; // never answers
    await expect(fetchProject(KEY, { baseUrl, timeoutMs: 100 })).resolves.toEqual({
      status: "unavailable",
      reason: "timeout",
    });
  });

  it("reports a refused connection as unavailable", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(fetchProject(KEY, { baseUrl: `http://127.0.0.1:${port}` })).resolves.toEqual({
      status: "unavailable",
      reason: "network error",
    });
  });
});

describe("fetchEndpointOverview", () => {
  const endpoint = (id: string, extra: object = {}) => ({
    id,
    url: `https://example.com/${id}`,
    description: null,
    eventTypes: ["invoice.paid"],
    enabled: true,
    previousSecretExpiresAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
    ...extra,
  });
  const stats = (endpointId: string, counts: object) => ({
    endpointId,
    pending: 0,
    succeeded: 0,
    failed: 0,
    dead: 0,
    successRate: null,
    ...counts,
  });

  /** Answers the two routes with the given bodies (or statuses). */
  function api(list: unknown, statsBody: unknown, statuses = { list: 200, stats: 200 }): Handler {
    return (req, res) => {
      const isStats = req.url?.startsWith("/v1/endpoints/stats") ?? false;
      json(isStats ? statuses.stats : statuses.list, isStats ? statsBody : list)(req, res);
    };
  }

  beforeEach(() => {
    requestedUrls = [];
  });

  it("joins endpoints with their stats, in the list's order", async () => {
    handler = api(
      { data: [endpoint("a", { description: "billing" }), endpoint("b", { enabled: false })] },
      {
        windowHours: 24,
        data: [
          stats("b", { failed: 2, successRate: 0 }),
          stats("a", { succeeded: 3, dead: 1, pending: 2, successRate: 0.75 }),
        ],
      },
    );

    const result = await fetchEndpointOverview(KEY, { baseUrl });

    expect(requestedUrls.sort()).toEqual(["/v1/endpoints", "/v1/endpoints/stats?windowHours=24"]);
    expect(result).toEqual({
      status: "ok",
      overview: {
        windowHours: 24,
        endpoints: [
          {
            id: "a",
            url: "https://example.com/a",
            description: "billing",
            eventTypes: ["invoice.paid"],
            enabled: true,
            createdAt: "2026-12-01T09:00:00.000Z",
            stats: { pending: 2, succeeded: 3, failed: 0, dead: 1, successRate: 0.75 },
          },
          expect.objectContaining({
            id: "b",
            enabled: false,
            stats: { pending: 0, succeeded: 0, failed: 2, dead: 0, successRate: 0 },
          }),
        ],
      },
    });
  });

  it("asks for the window it is given", async () => {
    handler = api({ data: [] }, { windowHours: 168, data: [] });
    const result = await fetchEndpointOverview(KEY, { baseUrl, windowHours: 168 });
    expect(requestedUrls).toContain("/v1/endpoints/stats?windowHours=168");
    expect(result).toEqual({ status: "ok", overview: { windowHours: 168, endpoints: [] } });
  });

  it("gives zeros to an endpoint created after the stats were read", async () => {
    handler = api({ data: [endpoint("new")] }, { windowHours: 24, data: [] });
    const result = await fetchEndpointOverview(KEY, { baseUrl });
    expect(result.status === "ok" && result.overview.endpoints[0]?.stats).toEqual({
      pending: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
      successRate: null,
    });
  });

  it("reports unauthorized if either call is refused", async () => {
    handler = api({ data: [] }, { message: "no" }, { list: 200, stats: 401 });
    await expect(fetchEndpointOverview(KEY, { baseUrl })).resolves.toEqual({
      status: "unauthorized",
    });
    handler = api({ message: "no" }, { windowHours: 24, data: [] }, { list: 401, stats: 200 });
    await expect(fetchEndpointOverview(KEY, { baseUrl })).resolves.toEqual({
      status: "unauthorized",
    });
  });

  it("reports an API without the stats route, or a malformed body, as unavailable", async () => {
    handler = api({ data: [] }, { message: "Not Found" }, { list: 200, stats: 404 });
    await expect(fetchEndpointOverview(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "HTTP 404",
    });
    handler = api(
      { data: [endpoint("a")] },
      { windowHours: 24, data: [stats("a", { successRate: 1.5 })] },
    );
    await expect(fetchEndpointOverview(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
    handler = api(
      { data: [endpoint("a", { eventTypes: "invoice.paid" })] },
      { windowHours: 24, data: [] },
    );
    await expect(fetchEndpointOverview(KEY, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
  });
});

const ENDPOINT_ID = "5f0c6a1e-3b7d-4c2a-9e1f-0a1b2c3d4e5f";
const DELIVERY_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

const summary = (id: string, extra: object = {}) => ({
  id,
  eventId: "1e2d3c4b-5a69-4788-9a0b-c1d2e3f4a5b6",
  eventType: "invoice.paid",
  endpointId: ENDPOINT_ID,
  status: "failed",
  attemptCount: 3,
  createdAt: "2026-12-02T10:00:00.000Z",
  updatedAt: "2026-12-02T10:05:00.000Z",
  ...extra,
});

describe("fetchEndpointDeliveries", () => {
  const endpoint = {
    id: ENDPOINT_ID,
    url: "https://example.com/hooks",
    description: "billing",
    eventTypes: ["invoice.paid"],
    enabled: true,
    previousSecretExpiresAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T09:00:00.000Z",
  };

  function api(endpointBody: unknown, list: unknown, statuses = { one: 200, list: 200 }): Handler {
    return (req, res) => {
      const isList = req.url?.startsWith("/v1/deliveries") ?? false;
      json(isList ? statuses.list : statuses.one, isList ? list : endpointBody)(req, res);
    };
  }

  beforeEach(() => {
    requestedUrls = [];
  });

  it("returns the endpoint and its deliveries, asking for both in parallel", async () => {
    handler = api(endpoint, { data: [summary(DELIVERY_ID, { extra: 1 })] });
    await expect(fetchEndpointDeliveries(KEY, ENDPOINT_ID, { baseUrl })).resolves.toEqual({
      status: "ok",
      result: {
        endpoint: {
          id: ENDPOINT_ID,
          url: "https://example.com/hooks",
          description: "billing",
          eventTypes: ["invoice.paid"],
          enabled: true,
          createdAt: "2026-12-01T09:00:00.000Z",
        },
        deliveries: [summary(DELIVERY_ID)],
      },
    });
    expect(requestedUrls.sort()).toEqual([
      `/v1/deliveries?endpointId=${ENDPOINT_ID}&limit=50`,
      `/v1/endpoints/${ENDPOINT_ID}`,
    ]);
  });

  it("reports an unknown endpoint as not found", async () => {
    handler = api({ message: "Endpoint not found" }, { message: "no" }, { one: 404, list: 404 });
    await expect(fetchEndpointDeliveries(KEY, ENDPOINT_ID, { baseUrl })).resolves.toEqual({
      status: "not_found",
    });
  });

  it("doesn't ask the API about an id that isn't a UUID", async () => {
    handler = json(500, {});
    for (const id of ["stats", "../project", ""]) {
      await expect(fetchEndpointDeliveries(KEY, id, { baseUrl })).resolves.toEqual({
        status: "not_found",
      });
    }
    expect(requestedUrls).toEqual([]);
  });

  it("reports unauthorized if either call is refused", async () => {
    handler = api(endpoint, { message: "no" }, { one: 200, list: 401 });
    await expect(fetchEndpointDeliveries(KEY, ENDPOINT_ID, { baseUrl })).resolves.toEqual({
      status: "unauthorized",
    });
  });

  it("refuses a delivery with an unknown status", async () => {
    handler = api(endpoint, { data: [summary(DELIVERY_ID, { status: "lost" })] });
    await expect(fetchEndpointDeliveries(KEY, ENDPOINT_ID, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
  });
});

describe("fetchDeliveryDetail", () => {
  const attempt = (attemptNumber: number, extra: object = {}) => ({
    attemptNumber,
    statusCode: 503,
    durationMs: 120,
    responseBody: "busy",
    error: null,
    attemptedAt: "2026-12-02T10:00:00.000Z",
    ...extra,
  });
  const detail = {
    ...summary(DELIVERY_ID),
    endpointUrl: "https://example.com/hooks",
    requestBody: '{"id":"e","type":"invoice.paid","createdAt":"x","data":{}}',
    attempts: [
      attempt(1, { statusCode: null, responseBody: null, error: "timed out after 10000 ms" }),
      attempt(2),
    ],
  };

  it("returns the delivery with its attempts", async () => {
    handler = json(200, detail);
    await expect(fetchDeliveryDetail(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "ok",
      delivery: detail,
    });
    expect(lastRequest?.url).toBe(`/v1/deliveries/${DELIVERY_ID}`);
  });

  it("reports a delivery the key can't see as not found", async () => {
    handler = json(404, { message: "Delivery not found" });
    await expect(fetchDeliveryDetail(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "not_found",
    });
    await expect(fetchDeliveryDetail(KEY, "not-a-uuid", { baseUrl })).resolves.toEqual({
      status: "not_found",
    });
  });

  it("refuses a malformed attempt", async () => {
    handler = json(200, { ...detail, attempts: [attempt(1, { durationMs: "120" })] });
    await expect(fetchDeliveryDetail(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
  });
});

describe("replayDelivery", () => {
  const replayed = {
    id: DELIVERY_ID,
    eventId: "e1",
    endpointId: "ep1",
    status: "pending",
    attemptCount: 12,
  };

  it("posts to the replay route and returns the queued delivery", async () => {
    let body = "";
    handler = (req, res) => {
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => json(202, replayed)(req, res));
    };
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "ok",
      delivery: { id: DELIVERY_ID, status: "pending", attemptCount: 12 },
    });
    expect(lastRequest?.method).toBe("POST");
    expect(lastRequest?.url).toBe(`/v1/deliveries/${DELIVERY_ID}/replay`);
    expect(lastRequest?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(body).toBe("");
  });

  it("passes on the API's reason when the delivery can't be replayed", async () => {
    handler = json(409, {
      message: "endpoint is disabled; enable it first",
      error: "Conflict",
      statusCode: 409,
    });
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "conflict",
      reason: "endpoint is disabled; enable it first",
    });

    handler = json(409, { message: ["first", "second"] });
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "conflict",
      reason: "first; second",
    });
  });

  it("still reports a conflict when the 409 body is unreadable", async () => {
    handler = (_req, res) => {
      res.writeHead(409);
      res.end("<html>");
    };
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "conflict",
      reason: "the delivery can't be replayed right now",
    });
  });

  it("reports 401 as unauthorized and 404 as not found", async () => {
    handler = json(401, { message: "Missing or invalid API key" });
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "unauthorized",
    });
    handler = json(404, { message: "Delivery not found" });
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "not_found",
    });
  });

  it("doesn't ask the API about an id that isn't a UUID", async () => {
    requestedUrls = [];
    await expect(replayDelivery(KEY, "../endpoints", { baseUrl })).resolves.toEqual({
      status: "not_found",
    });
    expect(requestedUrls).toEqual([]);
  });

  it("treats anything but a well-formed 202 as unavailable", async () => {
    handler = json(200, replayed);
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "HTTP 200",
    });
    handler = json(202, { ...replayed, status: "queued" });
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl })).resolves.toEqual({
      status: "unavailable",
      reason: "unexpected response",
    });
    handler = () => undefined;
    await expect(replayDelivery(KEY, DELIVERY_ID, { baseUrl, timeoutMs: 100 })).resolves.toEqual({
      status: "unavailable",
      reason: "timeout",
    });
  });
});
