import "reflect-metadata";
import { randomBytes, randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { apiKeys, deliveries, projects } from "@hookline/db";
import { DELIVERY_QUEUE, redisConnection } from "@hookline/queue";
import { SpanKind, SpanStatusCode, shutdownTracing, startTracing } from "@hookline/telemetry";
import { createDeliveryWorker } from "@hookline/worker";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { eq } from "drizzle-orm";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { generateApiKey } from "../src/auth/api-key";
import { Receiver } from "./support/receiver";
import { createTestDatabase, type TestDatabase } from "./support/test-database";
import { redisUrl } from "./support/test-redis";

const describeWithServices = process.env.DATABASE_URL && redisUrl ? describe : describe.skip;

// The API and an in-process worker share one tracer provider here, so a
// single trace can be followed from the HTTP request to the webhook POST,
// across the real Redis queue.
describeWithServices("tracing, end to end", () => {
  const prefix = `hookline-test-${randomUUID()}`;
  const exporter = new InMemorySpanExporter();
  const receiver = new Receiver();
  const originalEnv = { ...process.env };
  let testDb: TestDatabase;
  let app: INestApplication;
  let worker: ReturnType<typeof createDeliveryWorker>;
  let key: string;

  beforeAll(async () => {
    startTracing({ serviceName: "hookline-api-test", exporter, env: {} });
    testDb = await createTestDatabase();
    process.env.DATABASE_URL = testDb.url;
    process.env.QUEUE_PREFIX = prefix;
    await receiver.start();

    const [project] = await testDb.db.insert(projects).values({ name: "Acme" }).returning();
    if (!project) throw new Error("insert returned no row");
    const generated = generateApiKey();
    await testDb.db.insert(apiKeys).values({
      projectId: project.id,
      name: "test",
      prefix: generated.prefix,
      keyHash: generated.hash,
    });
    key = generated.key;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    worker = createDeliveryWorker({
      db: testDb.db,
      connection: redisConnection(redisUrl as string),
      prefix,
    });
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await worker?.close();
    // Closing the app also shuts tracing down (TelemetryModule).
    await app?.close();
    await shutdownTracing();
    await receiver.stop();
    process.env = originalEnv;
    await testDb?.drop();
  });

  beforeEach(() => exporter.reset());

  const spans = () => exporter.getFinishedSpans();
  const named = (name: string): ReadableSpan => {
    const found = spans().find((s) => s.name === name);
    if (!found)
      throw new Error(
        `no span named ${name}; saw ${spans()
          .map((s) => s.name)
          .join(", ")}`,
      );
    return found;
  };
  const idOf = (span: ReadableSpan) => span.spanContext().spanId;
  const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

  async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it("follows one event from the request to the webhook in a single trace", async () => {
    await request(app.getHttpServer())
      .post("/v1/endpoints")
      .set("Authorization", `Bearer ${key}`)
      .send({ url: receiver.url, eventTypes: ["invoice.paid"] })
      .expect(201);
    exporter.reset();

    // The producer's own trace context: Hookline's spans should join it.
    const traceId = randomBytes(16).toString("hex");
    const callerSpanId = randomBytes(8).toString("hex");
    const res = await request(app.getHttpServer())
      .post("/v1/events")
      .set("Authorization", `Bearer ${key}`)
      .set("traceparent", `00-${traceId}-${callerSpanId}-01`)
      .send({ type: "invoice.paid", payload: { id: "inv_1" } })
      .expect(202);
    const event = res.body as { id: string; deliveries: { id: string }[] };
    const deliveryId = event.deliveries[0]?.id as string;

    await waitFor(async () => {
      const [row] = await testDb.db.select().from(deliveries).where(eq(deliveries.id, deliveryId));
      return row?.status === "succeeded" && spans().some((s) => s.name === "POST");
    });

    const server = named("POST /v1/events");
    const accept = named("accept event");
    const send = named(`send ${DELIVERY_QUEUE}`);
    const processed = named(`process ${DELIVERY_QUEUE}`);
    const webhook = named("POST");

    for (const span of [server, accept, send, processed, webhook]) {
      expect(span.spanContext().traceId).toBe(traceId);
    }
    expect(parentOf(server)).toBe(callerSpanId);
    expect(parentOf(accept)).toBe(idOf(server));
    expect(parentOf(send)).toBe(idOf(accept));
    expect(parentOf(processed)).toBe(idOf(send));
    expect(parentOf(webhook)).toBe(idOf(processed));

    expect(server.kind).toBe(SpanKind.SERVER);
    expect(server.attributes).toMatchObject({
      "http.request.method": "POST",
      "http.route": "/v1/events",
      "http.response.status_code": 202,
    });
    expect(accept.attributes).toMatchObject({
      "hookline.event.id": event.id,
      "hookline.event.type": "invoice.paid",
      "hookline.event.replayed": false,
      "hookline.deliveries.count": 1,
    });
    expect(send.kind).toBe(SpanKind.PRODUCER);
    expect(send.attributes).toMatchObject({ "messaging.batch.message_count": 1 });
    expect(processed.attributes).toMatchObject({
      "hookline.delivery.id": deliveryId,
      "hookline.delivery.outcome": "succeeded",
    });
    expect(webhook.attributes).toMatchObject({ "http.response.status_code": 200 });
  });

  it("names request spans by route template, not by id", async () => {
    const id = randomUUID();
    await request(app.getHttpServer())
      .get(`/v1/deliveries/${id}?secret=1`)
      .set("Authorization", `Bearer ${key}`)
      .expect(404);
    const span = named("GET /v1/deliveries/:id");
    expect(span.attributes).toMatchObject({
      "http.route": "/v1/deliveries/:id",
      "url.path": `/v1/deliveries/${id}`,
      "http.response.status_code": 404,
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("traces requests the guards refuse", async () => {
    await request(app.getHttpServer()).get("/v1/project").expect(401);
    expect(named("GET /v1/project").attributes).toMatchObject({
      "http.response.status_code": 401,
    });
  });

  it("names unmatched requests by method only", async () => {
    await request(app.getHttpServer())
      .get("/nope")
      .set("Authorization", `Bearer ${key}`)
      .expect(404);
    expect(named("GET").attributes).toMatchObject({
      "url.path": "/nope",
      "http.response.status_code": 404,
    });
  });

  it("starts a trace of its own when the caller sends none", async () => {
    await request(app.getHttpServer()).get("/health").expect(200);
    expect(named("GET /health").parentSpanContext).toBeUndefined();
  });
});
