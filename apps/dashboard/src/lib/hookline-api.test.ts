import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchProject } from "./hookline-api";

// A real HTTP server standing in for the API, so the tests exercise fetch,
// headers and timeouts rather than a mock of them.
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
let lastRequest: IncomingMessage | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    lastRequest = req;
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
