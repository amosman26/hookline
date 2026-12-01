import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { apiKeys, deliveries, endpoints, events, projects } from "@hookline/db";
import { eq } from "drizzle-orm";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { generateApiKey } from "../src/auth/api-key";
import { createTestDatabase, describeWithDb, type TestDatabase } from "./support/test-database";

describeWithDb("endpoints API", () => {
  let testDb: TestDatabase;
  let app: INestApplication;
  let key: string;
  let otherKey: string;
  const originalUrl = process.env.DATABASE_URL;

  async function projectWithKey(name: string): Promise<string> {
    const [project] = await testDb.db.insert(projects).values({ name }).returning();
    if (!project) throw new Error("insert returned no row");
    const generated = generateApiKey();
    await testDb.db.insert(apiKeys).values({
      projectId: project.id,
      name: "test",
      prefix: generated.prefix,
      keyHash: generated.hash,
    });
    return generated.key;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    process.env.DATABASE_URL = testDb.url;
    key = await projectWithKey("Acme");
    otherKey = await projectWithKey("Globex");

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    process.env.DATABASE_URL = originalUrl;
    await testDb?.drop();
  });

  const api = (as: string = key) => {
    const agent = request(app.getHttpServer());
    const auth = `Bearer ${as}`;
    return {
      get: (path: string) => agent.get(path).set("Authorization", auth),
      post: (path: string) => agent.post(path).set("Authorization", auth),
      patch: (path: string) => agent.patch(path).set("Authorization", auth),
      delete: (path: string) => agent.delete(path).set("Authorization", auth),
    };
  };

  async function createEndpoint(body: object = {}): Promise<{ id: string; secret: string }> {
    const res = await api()
      .post("/v1/endpoints")
      .send({ url: "https://example.com/hooks", eventTypes: ["invoice.paid"], ...body })
      .expect(201);
    return res.body;
  }

  it("registers an endpoint and returns its signing secret once", async () => {
    const res = await api()
      .post("/v1/endpoints")
      .send({
        url: "https://example.com/hooks",
        description: "billing",
        eventTypes: ["invoice.paid", "invoice.created"],
      })
      .expect(201);

    expect(res.body).toMatchObject({
      url: "https://example.com/hooks",
      description: "billing",
      eventTypes: ["invoice.created", "invoice.paid"],
      enabled: true,
    });
    expect(res.body.secret).toMatch(/^whsec_/);

    const [row] = await testDb.db.select().from(endpoints).where(eq(endpoints.id, res.body.id));
    expect(row?.secret).toBe(res.body.secret);

    const fetched = await api().get(`/v1/endpoints/${res.body.id}`).expect(200);
    expect(fetched.body).not.toHaveProperty("secret");
    expect(fetched.body.eventTypes).toEqual(["invoice.created", "invoice.paid"]);
  });

  it("lists only the caller's endpoints, without secrets", async () => {
    const mine = await createEndpoint();
    await api(otherKey)
      .post("/v1/endpoints")
      .send({ url: "https://globex.test/hooks", eventTypes: ["a"] })
      .expect(201);

    const res = await api().get("/v1/endpoints").expect(200);
    const ids = res.body.data.map((e: { id: string }) => e.id);
    expect(ids).toContain(mine.id);
    expect(
      res.body.data.every((e: { url: string }) => e.url.startsWith("https://example.com")),
    ).toBe(true);
    expect(res.body.data.some((e: object) => "secret" in e)).toBe(false);
  });

  it("changes the subscribed event types and the enabled flag", async () => {
    const { id } = await createEndpoint();
    const res = await api()
      .patch(`/v1/endpoints/${id}`)
      .send({ eventTypes: ["user.created", "user.deleted"], enabled: false })
      .expect(200);

    expect(res.body).toMatchObject({
      eventTypes: ["user.created", "user.deleted"],
      enabled: false,
      url: "https://example.com/hooks",
    });
    expect(Date.parse(res.body.updatedAt)).toBeGreaterThanOrEqual(Date.parse(res.body.createdAt));
  });

  it("deletes an endpoint", async () => {
    const { id } = await createEndpoint();
    await api().delete(`/v1/endpoints/${id}`).expect(204);
    await api().get(`/v1/endpoints/${id}`).expect(404);
    await api().delete(`/v1/endpoints/${id}`).expect(404);
  });

  it("hides another project's endpoint behind a 404", async () => {
    const { id } = await createEndpoint();
    await api(otherKey).get(`/v1/endpoints/${id}`).expect(404);
    await api(otherKey).patch(`/v1/endpoints/${id}`).send({ enabled: false }).expect(404);
    await api(otherKey).delete(`/v1/endpoints/${id}`).expect(404);
    await api().get(`/v1/endpoints/${id}`).expect(200);
  });

  it("lists every validation problem in a 400", async () => {
    const res = await api()
      .post("/v1/endpoints")
      .send({ url: "ftp://example.com", eventTypes: [] })
      .expect(400);
    expect(res.body.message).toEqual([
      "url must use http or https",
      "eventTypes must be a non-empty array",
    ]);
  });

  it("rejects an id that is not a UUID and 404s an unknown one", async () => {
    await api().get("/v1/endpoints/not-a-uuid").expect(400);
    await api().get(`/v1/endpoints/${randomUUID()}`).expect(404);
  });

  it("requires an API key", async () => {
    await request(app.getHttpServer()).get("/v1/endpoints").expect(401);
  });
  describe("secret rotation", () => {
    const HOUR_MS = 60 * 60 * 1000;

    async function stored(id: string) {
      const [row] = await testDb.db.select().from(endpoints).where(eq(endpoints.id, id));
      if (!row) throw new Error("endpoint not found");
      return row;
    }

    it("issues a new secret and keeps the old one signing for 24 hours by default", async () => {
      const created = await createEndpoint();
      const before = Date.now();

      const res = await api().post(`/v1/endpoints/${created.id}/rotate-secret`).expect(200);

      expect(res.body.id).toBe(created.id);
      expect(res.body.secret).toMatch(/^whsec_/);
      expect(res.body.secret).not.toBe(created.secret);
      const expiresAt = Date.parse(res.body.previousSecretExpiresAt);
      expect(expiresAt).toBeGreaterThan(before + 24 * HOUR_MS - 60_000);
      expect(expiresAt).toBeLessThan(Date.now() + 24 * HOUR_MS + 60_000);

      const row = await stored(created.id);
      expect(row.secret).toBe(res.body.secret);
      expect(row.previousSecret).toBe(created.secret);

      const fetched = await api().get(`/v1/endpoints/${created.id}`).expect(200);
      expect(fetched.body.previousSecretExpiresAt).toBe(res.body.previousSecretExpiresAt);
      expect(fetched.body).not.toHaveProperty("secret");
    });

    it("takes a custom overlap, and 0 retires the old secret at once", async () => {
      const created = await createEndpoint();

      const hour = await api()
        .post(`/v1/endpoints/${created.id}/rotate-secret`)
        .send({ overlapSeconds: 3600 })
        .expect(200);
      const expiresAt = Date.parse(hour.body.previousSecretExpiresAt);
      expect(Math.abs(expiresAt - (Date.now() + HOUR_MS))).toBeLessThan(60_000);

      const now = await api()
        .post(`/v1/endpoints/${created.id}/rotate-secret`)
        .send({ overlapSeconds: 0 })
        .expect(200);
      expect(now.body.previousSecretExpiresAt).toBeNull();
      const row = await stored(created.id);
      expect(row).toMatchObject({
        secret: now.body.secret,
        previousSecret: null,
        previousSecretExpiresAt: null,
      });
    });

    it("keeps at most two secrets: rotating again retires the oldest", async () => {
      const created = await createEndpoint();
      const first = await api().post(`/v1/endpoints/${created.id}/rotate-secret`).expect(200);
      const second = await api().post(`/v1/endpoints/${created.id}/rotate-secret`).expect(200);

      const row = await stored(created.id);
      expect(row.secret).toBe(second.body.secret);
      expect(row.previousSecret).toBe(first.body.secret);
      expect([row.secret, row.previousSecret]).not.toContain(created.secret);
    });

    it("reports no previous secret once the overlap has ended", async () => {
      const created = await createEndpoint();
      await api().post(`/v1/endpoints/${created.id}/rotate-secret`).expect(200);
      await testDb.db
        .update(endpoints)
        .set({ previousSecretExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(endpoints.id, created.id));

      const fetched = await api().get(`/v1/endpoints/${created.id}`).expect(200);
      expect(fetched.body.previousSecretExpiresAt).toBeNull();
    });

    it("validates the body and hides other projects' endpoints", async () => {
      const created = await createEndpoint();

      const bad = await api()
        .post(`/v1/endpoints/${created.id}/rotate-secret`)
        .send({ overlapSeconds: -5, secret: "whsec_mine" })
        .expect(400);
      expect(bad.body.message).toEqual([
        "secret is not a known field",
        "overlapSeconds must be an integer from 0 to 604800 (7 days)",
      ]);

      await api(otherKey).post(`/v1/endpoints/${created.id}/rotate-secret`).expect(404);
      await api().post(`/v1/endpoints/${randomUUID()}/rotate-secret`).expect(404);
      await api().post("/v1/endpoints/not-a-uuid/rotate-secret").expect(400);
      expect((await stored(created.id)).secret).toBe(created.secret);
    });
  });

  describe("delivery stats", () => {
    let statsKey: string;
    let projectId: string;

    beforeAll(async () => {
      statsKey = await projectWithKey("Stats");
      const res = await api(statsKey).get("/v1/project").expect(200);
      projectId = res.body.id;
    });

    async function addDeliveries(
      endpointId: string,
      statuses: ("pending" | "succeeded" | "failed" | "dead")[],
      createdAt = new Date(),
    ): Promise<void> {
      for (const status of statuses) {
        const [event] = await testDb.db
          .insert(events)
          .values({ projectId, type: "invoice.paid", payload: {}, createdAt })
          .returning();
        if (!event) throw new Error("insert returned no row");
        await testDb.db
          .insert(deliveries)
          .values({ projectId, eventId: event.id, endpointId, status, createdAt });
      }
    }

    it("counts deliveries by status and works out the success rate", async () => {
      const register = async (url: string): Promise<{ id: string }> =>
        (
          await api(statsKey)
            .post("/v1/endpoints")
            .send({ url, eventTypes: ["invoice.paid"] })
            .expect(201)
        ).body;
      const busy = await register("https://example.com/busy");
      const quiet = await register("https://example.com/quiet");

      await addDeliveries(busy.id, ["succeeded", "succeeded", "succeeded", "failed", "dead"]);
      await addDeliveries(busy.id, ["pending"]);
      // Older than the default 24-hour window.
      await addDeliveries(busy.id, ["failed", "failed"], new Date(Date.now() - 48 * 3600_000));

      const res = await api(statsKey).get("/v1/endpoints/stats").expect(200);
      expect(res.body).toEqual({
        windowHours: 24,
        data: [
          {
            endpointId: busy.id,
            pending: 1,
            succeeded: 3,
            failed: 1,
            dead: 1,
            successRate: 0.6,
          },
          { endpointId: quiet.id, pending: 0, succeeded: 0, failed: 0, dead: 0, successRate: null },
        ],
      });

      const week = await api(statsKey).get("/v1/endpoints/stats?windowHours=168").expect(200);
      expect(week.body.windowHours).toBe(168);
      expect(week.body.data[0]).toMatchObject({ succeeded: 3, failed: 3, dead: 1 });
      expect(week.body.data[0].successRate).toBeCloseTo(3 / 7);
    });

    it("leaves out other projects' endpoints", async () => {
      const own = await api(otherKey).get("/v1/endpoints").expect(200);
      const res = await api(otherKey).get("/v1/endpoints/stats").expect(200);
      expect(res.body.data.map((row: { endpointId: string }) => row.endpointId)).toEqual(
        own.body.data.map((endpoint: { id: string }) => endpoint.id),
      );
      const statsIds = (await api(statsKey).get("/v1/endpoints").expect(200)).body.data.map(
        (endpoint: { id: string }) => endpoint.id,
      );
      expect(statsIds).toHaveLength(2);
      for (const id of statsIds) {
        expect(res.body.data).not.toContainEqual(expect.objectContaining({ endpointId: id }));
      }
    });

    it("validates windowHours", async () => {
      for (const bad of ["0", "721", "1.5", "day"]) {
        const res = await api(statsKey).get(`/v1/endpoints/stats?windowHours=${bad}`).expect(400);
        expect(res.body.message).toEqual([
          "windowHours must be a whole number from 1 to 720 (30 days)",
        ]);
      }
    });

    it("requires an API key", async () => {
      await request(app.getHttpServer()).get("/v1/endpoints/stats").expect(401);
    });
  });
});
