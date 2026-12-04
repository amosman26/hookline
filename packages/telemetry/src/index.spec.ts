import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  activeSpan,
  contextFromCarrier,
  inSpan,
  markFailed,
  runInContext,
  shutdownTracing,
  SpanKind,
  SpanStatusCode,
  startSpan,
  startTracing,
  traceCarrier,
  tracingEnabled,
} from "./index";

const execFileAsync = promisify(execFile);
const packageRoot = join(__dirname, "..");

afterEach(() => shutdownTracing());

describe("tracingEnabled", () => {
  it("is off without an OTLP endpoint", () => {
    expect(tracingEnabled({})).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "  " })).toBe(false);
  });

  it("is on with either the general or the traces endpoint", () => {
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318" })).toBe(true);
    expect(
      tracingEnabled({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces" }),
    ).toBe(true);
  });

  it("respects OTEL_SDK_DISABLED", () => {
    expect(
      tracingEnabled({
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
        OTEL_SDK_DISABLED: "TRUE",
      }),
    ).toBe(false);
  });
});

describe("when tracing is off", () => {
  it("registers nothing, so jobs carry no trace context", async () => {
    const tracing = startTracing({ serviceName: "test", env: {} });
    expect(tracing.enabled).toBe(false);
    await inSpan("work", {}, () => {
      expect(traceCarrier()).toBeUndefined();
      return Promise.resolve();
    });
  });

  it("still runs the function and passes on its result and errors", async () => {
    startTracing({ serviceName: "test", env: {} });
    await expect(inSpan("ok", {}, () => Promise.resolve(42))).resolves.toBe(42);
    await expect(inSpan("bad", {}, () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
  });
});

describe("with tracing on", () => {
  let exporter: InMemorySpanExporter;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    startTracing({ serviceName: "hookline-test", serviceVersion: "9.9.9", exporter, env: {} });
  });

  const span = (name: string) => {
    const found = exporter.getFinishedSpans().find((s) => s.name === name);
    if (!found) throw new Error(`no span named ${name}`);
    return found;
  };

  it("refuses to start twice", () => {
    expect(() => startTracing({ serviceName: "again", exporter, env: {} })).toThrow(
      "already started",
    );
  });

  it("records spans with kind, attributes and the service resource", async () => {
    await inSpan(
      "accept",
      { kind: SpanKind.PRODUCER, attributes: { "hookline.event.type": "invoice.paid" } },
      (s) => {
        s.setAttribute("hookline.deliveries.count", 2);
        return Promise.resolve();
      },
    );
    const accepted = span("accept");
    expect(accepted.kind).toBe(SpanKind.PRODUCER);
    expect(accepted.attributes).toEqual({
      "hookline.event.type": "invoice.paid",
      "hookline.deliveries.count": 2,
    });
    expect(accepted.resource.attributes).toMatchObject({
      "service.name": "hookline-test",
      "service.version": "9.9.9",
    });
  });

  it("nests spans through awaits", async () => {
    await inSpan("outer", {}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await inSpan("inner", {}, () => Promise.resolve());
    });
    const outer = span("outer");
    const inner = span("inner");
    expect(inner.spanContext().traceId).toBe(outer.spanContext().traceId);
    expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
  });

  it("marks a span failed when the function throws, and rethrows", async () => {
    await expect(
      inSpan("bad", {}, () => Promise.reject(new Error("database is down"))),
    ).rejects.toThrow("database is down");
    const bad = span("bad");
    expect(bad.status).toEqual({ code: SpanStatusCode.ERROR, message: "database is down" });
    expect(bad.events.map((e) => e.name)).toEqual(["exception"]);
  });

  it("marks a span failed for errors that are handled", async () => {
    await inSpan("handled", {}, (s) => {
      markFailed(s, "not an Error");
      return Promise.resolve();
    });
    expect(span("handled").status).toEqual({
      code: SpanStatusCode.ERROR,
      message: "not an Error",
    });
  });

  it("starts a span the caller ends, with children run in its context", async () => {
    const { span: request, context: ctx } = startSpan("GET", { kind: SpanKind.SERVER });
    await runInContext(ctx, () => inSpan("handler", {}, () => Promise.resolve()));
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(["handler"]);
    request.end();
    expect(span("handler").parentSpanContext?.spanId).toBe(span("GET").spanContext().spanId);
    expect(span("GET").kind).toBe(SpanKind.SERVER);
  });

  it("exposes the active span", async () => {
    expect(activeSpan()).toBeUndefined();
    await inSpan("work", {}, (s) => {
      expect(activeSpan()).toBe(s);
      return Promise.resolve();
    });
  });

  it("carries the trace across a queue job as W3C trace context", async () => {
    let carrier: Record<string, string> | undefined;
    await inSpan("enqueue", { kind: SpanKind.PRODUCER }, () => {
      // What a job's data goes through: JSON in Redis and back.
      carrier = JSON.parse(JSON.stringify(traceCarrier())) as Record<string, string>;
      return Promise.resolve();
    });
    expect(carrier?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    await inSpan("process", { kind: SpanKind.CONSUMER, parent: contextFromCarrier(carrier) }, () =>
      Promise.resolve(),
    );
    const producer = span("enqueue");
    const consumer = span("process");
    expect(consumer.spanContext().traceId).toBe(producer.spanContext().traceId);
    expect(consumer.parentSpanContext?.spanId).toBe(producer.spanContext().spanId);
  });

  it("starts a new trace when a job has no usable carrier", async () => {
    for (const carrier of [
      undefined,
      null,
      "x",
      {},
      { traceparent: "garbage" },
      { traceparent: 7 },
    ]) {
      await inSpan("orphan", { parent: contextFromCarrier(carrier) }, () => Promise.resolve());
    }
    const orphans = exporter.getFinishedSpans();
    expect(orphans).toHaveLength(6);
    for (const orphan of orphans) expect(orphan.parentSpanContext).toBeUndefined();
  });

  it("can be started again after shutdown", async () => {
    await shutdownTracing();
    const again = new InMemorySpanExporter();
    expect(startTracing({ serviceName: "again", exporter: again, env: {} }).enabled).toBe(true);
    await inSpan("second", {}, () => Promise.resolve());
    expect(again.getFinishedSpans().map((s) => s.name)).toEqual(["second"]);
  });
});

describe("OTLP export", () => {
  let server: Server;
  const received: { url: string | undefined; contentType: string | undefined; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          url: req.url,
          contentType: req.headers["content-type"],
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  // The exporter loads its HTTP agent with a dynamic import(), which Jest's VM
  // can't run, so this runs the built package in a real Node process: the same
  // way the API and worker use it. `pnpm test` builds first.
  it("sends spans to the collector named by OTEL_EXPORTER_OTLP_ENDPOINT", async () => {
    const { port } = server.address() as AddressInfo;
    const script = `
      const { startTracing, inSpan } = require("./dist/index.js");
      const tracing = startTracing({ serviceName: "hookline-otlp-test" });
      if (!tracing.enabled) throw new Error("tracing is off");
      inSpan("exported", {}, async () => {})
        .then(() => tracing.shutdown())
        .catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
    };
    await execFileAsync(process.execPath, ["-e", script], { cwd: packageRoot, env });

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.url).toBe("/v1/traces");
    expect(request?.contentType).toContain("application/json");
    expect(request?.body).toContain('"exported"');
    expect(request?.body).toContain('"hookline-otlp-test"');
  });
});
