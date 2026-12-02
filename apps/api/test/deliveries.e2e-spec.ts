import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  apiKeys,
  deliveries,
  deliveryAttempts,
  events,
  projects,
  type DeliveryStatus,
  type Event,
} from "@hookline/db";
import { webhookBody as workerWebhookBody } from "@hookline/worker";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { generateApiKey } from "../src/auth/api-key";
import { webhookBody } from "../src/deliveries/webhook-body";
import { createTestDatabase, describeWithDb, type TestDatabase } from "./support/test-database";

describe("webhookBody", () => {
  it("matches the body the worker sends, byte for byte", () => {
    const event: Event = {
      id: randomUUID(),
      projectId: randomUUID(),
      type: "invoice.paid",
      payload: { amount: 4200, currency: "GBP", lines: [{ sku: "a", note: "ünïcode" }] },
      idempotencyKey: null,
      createdAt: new Date("2026-12-02T18:00:00.123Z"),
    };
    expect(webhookBody(event)).toBe(workerWebhookBody(event));
  });
});

describeWithDb("deliveries API", () => {
  let testDb: TestDatabase;
  let app: INestApplication;
  let key: string;
  let otherKey: string;
  let projectId: string;
  const originalEnv = { ...process.env };

  async function projectWithKey(name: string): Promise<{ id: string; key: string }> {
    const [project] = await testDb.db.insert(projects).values({ name }).returning();
    if (!project) throw new Error("insert returned no row");
    const generated = generateApiKey();
    await testDb.db.insert(apiKeys).values({
      projectId: project.id,
      name: "test",
      prefix: generated.prefix,
      keyHash: generated.hash,
    });
    return { id: project.id, key: generated.key };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    process.env.DATABASE_URL = testDb.url;
    const acme = await projectWithKey("Acme");
    key = acme.key;
    projectId = acme.id;
    otherKey = (await projectWithKey("Globex")).key;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    // Assigning undefined to process.env stores the string "undefined".
    process.env = originalEnv;
    await testDb?.drop();
  });

  const get = (path: string, as: string = key) =>
    request(app.getHttpServer()).get(path).set("Authorization", `Bearer ${as}`);

  async function createEndpoint(): Promise<string> {
    const res = await request(app.getHttpServer())
      .post("/v1/endpoints")
      .set("Authorization", `Bearer ${key}`)
      .send({ url: "https://example.com/hooks", eventTypes: ["invoice.paid"] })
      .expect(201);
    return res.body.id;
  }

  /** Inserts an event and its delivery to `endpointId`, `secondsAgo` in the past. */
  async function addDelivery(
    endpointId: string,
    status: DeliveryStatus,
    secondsAgo: number,
    type = "invoice.paid",
  ): Promise<{ deliveryId: string; event: Event }> {
    const createdAt = new Date(Date.now() - secondsAgo * 1000);
    const [event] = await testDb.db
      .insert(events)
      .values({ projectId, type, payload: { n: secondsAgo }, createdAt })
      .returning();
    if (!event) throw new Error("insert returned no row");
    const [delivery] = await testDb.db
      .insert(deliveries)
      .values({ projectId, eventId: event.id, endpointId, status, createdAt, updatedAt: createdAt })
      .returning();
    if (!delivery) throw new Error("insert returned no row");
    return { deliveryId: delivery.id, event };
  }

  describe("GET /v1/deliveries", () => {
    let endpointId: string;
    const ids: Record<string, string> = {};

    beforeAll(async () => {
      endpointId = await createEndpoint();
      const other = await createEndpoint();
      ids.oldest = (await addDelivery(endpointId, "succeeded", 300)).deliveryId;
      ids.failed = (await addDelivery(endpointId, "failed", 200, "invoice.voided")).deliveryId;
      ids.newest = (await addDelivery(endpointId, "pending", 100)).deliveryId;
      await addDelivery(other, "succeeded", 50);
    });

    it("lists an endpoint's deliveries newest first with their event type", async () => {
      const res = await get(`/v1/deliveries?endpointId=${endpointId}`).expect(200);
      expect(res.body.data.map((d: { id: string }) => d.id)).toEqual([
        ids.newest,
        ids.failed,
        ids.oldest,
      ]);
      expect(res.body.data[1]).toEqual({
        id: ids.failed,
        eventId: expect.any(String),
        eventType: "invoice.voided",
        endpointId,
        status: "failed",
        attemptCount: 0,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
    });

    it("filters by status and limits the page", async () => {
      const failed = await get(`/v1/deliveries?endpointId=${endpointId}&status=failed`).expect(200);
      expect(failed.body.data.map((d: { id: string }) => d.id)).toEqual([ids.failed]);

      const page = await get(`/v1/deliveries?endpointId=${endpointId}&limit=2`).expect(200);
      expect(page.body.data.map((d: { id: string }) => d.id)).toEqual([ids.newest, ids.failed]);
    });

    it("answers 404 for another project's endpoint or an unknown one", async () => {
      await get(`/v1/deliveries?endpointId=${endpointId}`, otherKey).expect(404);
      await get(`/v1/deliveries?endpointId=${randomUUID()}`).expect(404);
    });

    it("validates the query", async () => {
      const missing = await get("/v1/deliveries").expect(400);
      expect(missing.body.message).toEqual([
        "endpointId is required and must be an endpoint id (UUID)",
      ]);

      const bad = await get(
        `/v1/deliveries?endpointId=${endpointId}&status=lost&limit=101&page=2`,
      ).expect(400);
      expect(bad.body.message).toEqual([
        "page is not a known query parameter",
        "status must be one of pending, succeeded, failed, dead",
        "limit must be a whole number from 1 to 100",
      ]);

      for (const limit of ["0", "1.5", "ten"]) {
        await get(`/v1/deliveries?endpointId=${endpointId}&limit=${limit}`).expect(400);
      }
    });

    it("requires an API key", async () => {
      await request(app.getHttpServer()).get(`/v1/deliveries?endpointId=${endpointId}`).expect(401);
    });
  });

  describe("GET /v1/deliveries/:id", () => {
    it("returns the request body and every attempt, oldest first", async () => {
      const endpointId = await createEndpoint();
      const { deliveryId, event } = await addDelivery(endpointId, "succeeded", 60);
      const first = new Date(Date.now() - 50_000);
      // Inserted out of order: the API sorts by attempt number.
      await testDb.db.insert(deliveryAttempts).values([
        {
          deliveryId,
          attemptNumber: 3,
          statusCode: 200,
          durationMs: 41,
          responseBody: "ok",
          attemptedAt: new Date(first.getTime() + 30_000),
        },
        {
          deliveryId,
          attemptNumber: 1,
          statusCode: null,
          durationMs: 10_000,
          error: "timed out after 10000 ms",
          attemptedAt: first,
        },
        {
          deliveryId,
          attemptNumber: 2,
          statusCode: 503,
          durationMs: 120,
          responseBody: '{"error":"maintenance"}',
          attemptedAt: new Date(first.getTime() + 5_000),
        },
      ]);

      const res = await get(`/v1/deliveries/${deliveryId}`).expect(200);
      expect(res.body).toMatchObject({
        id: deliveryId,
        eventId: event.id,
        eventType: "invoice.paid",
        endpointId,
        endpointUrl: "https://example.com/hooks",
        status: "succeeded",
      });
      expect(JSON.parse(res.body.requestBody)).toEqual({
        id: event.id,
        type: "invoice.paid",
        createdAt: event.createdAt.toISOString(),
        data: { n: 60 },
      });
      expect(res.body.requestBody).toBe(workerWebhookBody(event));
      expect(res.body.attempts).toEqual([
        {
          attemptNumber: 1,
          statusCode: null,
          durationMs: 10_000,
          responseBody: null,
          error: "timed out after 10000 ms",
          attemptedAt: first.toISOString(),
        },
        {
          attemptNumber: 2,
          statusCode: 503,
          durationMs: 120,
          responseBody: '{"error":"maintenance"}',
          error: null,
          attemptedAt: new Date(first.getTime() + 5_000).toISOString(),
        },
        {
          attemptNumber: 3,
          statusCode: 200,
          durationMs: 41,
          responseBody: "ok",
          error: null,
          attemptedAt: new Date(first.getTime() + 30_000).toISOString(),
        },
      ]);
    });

    it("returns an empty history for a delivery not yet attempted", async () => {
      const endpointId = await createEndpoint();
      const { deliveryId } = await addDelivery(endpointId, "pending", 1);
      const res = await get(`/v1/deliveries/${deliveryId}`).expect(200);
      expect(res.body.attempts).toEqual([]);
    });

    it("answers 404 for another project's delivery and 400 for a bad id", async () => {
      const endpointId = await createEndpoint();
      const { deliveryId } = await addDelivery(endpointId, "failed", 1);
      await get(`/v1/deliveries/${deliveryId}`, otherKey).expect(404);
      await get(`/v1/deliveries/${randomUUID()}`).expect(404);
      await get("/v1/deliveries/not-a-uuid").expect(400);
    });
  });
});
