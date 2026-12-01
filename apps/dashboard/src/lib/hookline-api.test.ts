import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchEndpointOverview, fetchProject } from "./hookline-api";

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
