import { randomUUID } from "node:crypto";
import { deliveries, endpoints, events, projects } from "@hookline/db";
import {
  DELIVER_JOB,
  DELIVERY_QUEUE,
  deliveryJobOptions,
  redisConnection,
  type DeliveryJobData,
} from "@hookline/queue";
import {
  inSpan,
  shutdownTracing,
  SpanKind,
  SpanStatusCode,
  startTracing,
  traceCarrier,
} from "@hookline/telemetry";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { Queue, type Worker } from "bullmq";
import type { DeliveryOutcome } from "../src/deliver";
import { createDeliveryWorker } from "../src/worker";
import { Receiver } from "./support/receiver";
import { createTestDatabase, type TestDatabase } from "./support/test-database";
import { redisUrl } from "./support/test-redis";

const describeWithServices = process.env.DATABASE_URL && redisUrl ? describe : describe.skip;

// Real worker, queue, Postgres and receiver; spans go to an in-memory
// exporter instead of a collector.
describeWithServices("delivery tracing", () => {
  const prefix = `hookline-test-${randomUUID()}`;
  const exporter = new InMemorySpanExporter();
  const receiver = new Receiver();
  let testDb: TestDatabase;
  let queue: Queue<DeliveryJobData>;
  let worker: Worker<DeliveryJobData, DeliveryOutcome>;

  beforeAll(async () => {
    startTracing({ serviceName: "hookline-worker-test", exporter, env: {} });
    testDb = await createTestDatabase();
    await receiver.start();
    const connection = redisConnection(redisUrl as string);
    queue = new Queue<DeliveryJobData>(DELIVERY_QUEUE, { connection, prefix });
    worker = createDeliveryWorker({ db: testDb.db, connection, prefix, retryDelay: () => 50 });
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await worker?.close();
    await queue?.obliterate({ force: true });
    await queue?.close();
    await receiver.stop();
    await testDb?.drop();
    await shutdownTracing();
  });

  beforeEach(() => {
    exporter.reset();
    receiver.received.length = 0;
    receiver.respond = () => ({ status: 200, body: "ok" });
  });

  async function pendingDelivery(): Promise<{ deliveryId: string; eventId: string }> {
    const [project] = await testDb.db.insert(projects).values({ name: "Acme" }).returning();
    if (!project) throw new Error("insert returned no row");
    const [endpoint] = await testDb.db
      .insert(endpoints)
      .values({ projectId: project.id, url: receiver.url, secret: "whsec_test" })
      .returning();
    if (!endpoint) throw new Error("insert returned no row");
    const [event] = await testDb.db
      .insert(events)
      .values({ projectId: project.id, type: "order.paid", payload: { n: 1 } })
      .returning();
    if (!event) throw new Error("insert returned no row");
    const [delivery] = await testDb.db
      .insert(deliveries)
      .values({ projectId: project.id, eventId: event.id, endpointId: endpoint.id })
      .returning();
    if (!delivery) throw new Error("insert returned no row");
    return { deliveryId: delivery.id, eventId: event.id };
  }

  /** Queues the delivery from inside a PRODUCER span, as the API does. */
  async function enqueueTraced(deliveryId: string): Promise<ReadableSpan> {
    await inSpan("test producer", { kind: SpanKind.PRODUCER }, async () => {
      const trace = traceCarrier();
      if (!trace) throw new Error("no trace context to carry");
      await queue.add(DELIVER_JOB, { deliveryId, trace }, deliveryJobOptions(deliveryId));
    });
    return spansNamed("test producer")[0] as ReadableSpan;
  }

  const spansNamed = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);
  const consumerSpans = () => spansNamed(`process ${DELIVERY_QUEUE}`);
  const clientSpans = () => spansNamed("POST");
  const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;
  const idOf = (span: ReadableSpan) => span.spanContext().spanId;

  async function waitForSpans(count: number, timeoutMs = 10_000): Promise<ReadableSpan[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const spans = consumerSpans();
      if (spans.length >= count) return spans;
      if (Date.now() > deadline) throw new Error(`saw ${spans.length} of ${count} consumer spans`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it("continues the producer's trace and records the attempt and the HTTP call", async () => {
    const { deliveryId, eventId } = await pendingDelivery();
    const producer = await enqueueTraced(deliveryId);

    const [consumer] = await waitForSpans(1);
    if (!consumer) throw new Error("no consumer span");
    expect(consumer.kind).toBe(SpanKind.CONSUMER);
    expect(consumer.spanContext().traceId).toBe(producer.spanContext().traceId);
    expect(parentOf(consumer)).toBe(idOf(producer));
    expect(consumer.attributes).toMatchObject({
      "messaging.system": "bullmq",
      "messaging.destination.name": DELIVERY_QUEUE,
      "messaging.message.id": deliveryId,
      "hookline.delivery.id": deliveryId,
      "hookline.event.id": eventId,
      "hookline.event.type": "order.paid",
      "hookline.delivery.attempt": 1,
      "hookline.delivery.outcome": "succeeded",
    });
    expect(consumer.status.code).toBe(SpanStatusCode.UNSET);

    const [client] = clientSpans();
    if (!client) throw new Error("no client span");
    expect(client.kind).toBe(SpanKind.CLIENT);
    expect(parentOf(client)).toBe(idOf(consumer));
    const { port } = new URL(receiver.url);
    expect(client.attributes).toEqual({
      "http.request.method": "POST",
      "url.scheme": "http",
      "server.address": "127.0.0.1",
      "server.port": Number(port),
      "http.response.status_code": 200,
    });
  });

  it("puts every retry of a delivery in the same trace", async () => {
    let calls = 0;
    receiver.respond = () => (++calls === 1 ? { status: 503 } : { status: 204 });
    const { deliveryId } = await pendingDelivery();
    const producer = await enqueueTraced(deliveryId);

    const [first, second] = await waitForSpans(2);
    if (!first || !second) throw new Error("expected two consumer spans");
    for (const attempt of [first, second]) {
      expect(attempt.spanContext().traceId).toBe(producer.spanContext().traceId);
      expect(parentOf(attempt)).toBe(idOf(producer));
    }
    expect(first.attributes).toMatchObject({
      "hookline.delivery.attempt": 1,
      "hookline.delivery.outcome": "retrying",
      "hookline.delivery.retry_in_ms": 50,
    });
    expect(second.attributes).toMatchObject({
      "hookline.delivery.attempt": 2,
      "hookline.delivery.outcome": "succeeded",
    });

    const [failedCall, okCall] = clientSpans();
    expect(failedCall?.status.code).toBe(SpanStatusCode.ERROR);
    expect(failedCall?.attributes).toMatchObject({
      "http.response.status_code": 503,
      "error.type": "503",
    });
    expect(okCall?.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("starts a new trace for a job queued without trace context", async () => {
    const { deliveryId } = await pendingDelivery();
    // What the start-up sweep does.
    await queue.add(DELIVER_JOB, { deliveryId }, deliveryJobOptions(deliveryId));

    const [consumer] = await waitForSpans(1);
    expect(consumer?.parentSpanContext).toBeUndefined();
    expect(consumer?.attributes["hookline.delivery.outcome"]).toBe("succeeded");
  });

  it("records a network failure on the HTTP span", async () => {
    const { deliveryId } = await pendingDelivery();
    await receiver.stop();
    try {
      await enqueueTraced(deliveryId);
      const [consumer] = await waitForSpans(1);
      expect(consumer?.attributes["hookline.delivery.outcome"]).toBe("retrying");
    } finally {
      await worker.pause();
      await receiver.start();
    }
    const [client] = clientSpans();
    expect(client?.status.code).toBe(SpanStatusCode.ERROR);
    expect(client?.attributes["error.type"]).toBe("network");
    expect(client?.attributes["http.response.status_code"]).toBeUndefined();
  });
});
