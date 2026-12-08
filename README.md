# Hookline

Reliable webhook delivery for your app: signed, queued and recorded attempt by attempt.

[![CI](https://github.com/amosman26/hookline/actions/workflows/ci.yml/badge.svg)](https://github.com/amosman26/hookline/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

> Early days. v0.2.0 adds retries with backoff, dead-lettering, replay, idempotency keys,
> rate limiting and secret rotation to the core delivery path. The dashboard and
> observability are next (see [Roadmap](#roadmap)). There is no hosted demo yet; the
> recording below is the dashboard running locally.

## Demo

![Signing in to the dashboard, opening a failing endpoint and replaying its delivery](docs/images/dashboard-demo.gif)

Sign in with a project API key, open an endpoint whose receiver answers `410 Gone`,
replay the failed delivery once the receiver is fixed, and watch the second attempt
succeed with the same `Hookline-Id`. Recorded with Playwright against the API, worker
and dashboard from this repository and a small local receiver; nothing is mocked.

| Endpoints with 24-hour success rates                                          | One delivery's attempts: two 503s, then a 200                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| ![Endpoints overview with success rates](docs/images/dashboard-endpoints.png) | ![Attempt timeline with request and response bodies](docs/images/dashboard-attempt-timeline.png) |

## Why

Sending webhooks looks like one HTTP call. In production it becomes a queue, a retry
policy, signatures your customers can verify, and a record of every attempt so you
can answer "did you send it?". Hookline is that layer as a small service: your app
posts an event once and Hookline owns getting it to every subscribed endpoint.

## Features

Working today (v0.2.0):

- **Project API keys.** Keys look like `hl_live_…`; only a SHA-256 hash is stored.
- **Endpoints and subscriptions.** Register URLs, subscribe each one to event types,
  enable or disable them. Each endpoint gets its own `whsec_…` signing secret.
- **Event ingestion with fan-out.** `POST /v1/events` stores the event and one
  delivery per subscribed endpoint in a single transaction, then queues them.
- **Idempotency keys.** `POST /v1/events` takes an optional `Idempotency-Key` header.
  A retry with the same key, type and payload gets the original event back (`202`,
  `Idempotent-Replayed: true`, deliveries with their current status) and nothing is
  stored or queued twice; the same key with a different event is refused with `422`.
  Keys are scoped to the project and don't expire yet.
- **Per-key rate limiting.** `POST /v1/events` allows 600 requests a minute per API key
  by default (`INGEST_RATE_LIMIT`, `INGEST_RATE_WINDOW_SECONDS`; `0` turns it off),
  counted in Redis so every API instance shares the budget. Responses carry
  `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`; beyond the limit the
  API answers `429` with `Retry-After` and stores nothing. It is a fixed window, so up
  to twice the limit can get through around a window boundary, and if Redis is
  unreachable the limit is skipped rather than refusing events.
- **Signed delivery.** HMAC-SHA256 over the id, timestamp and body, sent in
  `Hookline-*` headers. The signing package's `verify()` rejects timestamps more than
  five minutes from the receiver's clock, in either direction.
- **Secret rotation with an overlap.** `POST /v1/endpoints/:id/rotate-secret` issues a
  new secret and returns it once. The old one keeps signing alongside it for 24 hours
  by default (`overlapSeconds`, up to 7 days; `0` retires it at once), so every
  delivery in that window carries two `v1=` signatures and receivers can switch over
  without dropping a request. At most two secrets are ever active.
- **Retries with backoff.** Timeouts, network errors, 408, 429 and 5xx are retried with
  exponential backoff and full jitter (a random wait up to 5 s, then up to 10 s, 20 s
  and so on, longer if `Retry-After` asks, capped at 6 hours), up to 12 attempts. Any
  other 4xx fails the delivery at once.
- **Dead-lettering and replay.** A delivery still failing after its 12th attempt
  becomes `dead`, kept apart from `failed` (refused by the receiver), and the worker
  logs a warning. `POST /v1/deliveries/:id/replay` queues a `failed` or `dead` delivery
  again with a fresh set of 12 attempts; earlier attempts stay in its history and the
  event keeps its `Hookline-Id`.
- **Attempt history.** Every try is stored with status code, duration, the first
  4 KB of the response body and any network error.
- **Crash-safe queueing.** Postgres is the source of truth; on start-up the worker
  re-queues any delivery still pending, so a Redis outage or a missed enqueue
  doesn't lose work.

On main since v0.2.0: the start of the **dashboard** (`apps/dashboard`, Next.js). Sign in
by pasting a project API key; the dashboard checks it against the API and lists the
project's endpoints with their delivered, failed, dead and pending counts and success
rate over the last 24 hours (from `GET /v1/endpoints/stats`). Each endpoint opens on
its latest deliveries, and each delivery on its attempt timeline: the request body it
sent, then every attempt in order with its status code, duration, time since the
previous attempt, error and the stored response body. A failed or dead delivery can be
replayed from that view (`POST /v1/deliveries/:id/replay`); if the API refuses, for
example because the endpoint is disabled, its reason is shown beside the button.

Also on main: **OpenTelemetry tracing**, off until `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
Then the API and the worker send spans over OTLP/HTTP to that collector (Jaeger, Tempo,
Honeycomb or anything else that speaks OTLP), as `hookline-api` and `hookline-worker`.
One event is one trace: the API request, accepting the event, queueing its deliveries,
and in the worker every attempt and the webhook POST it made, retries included. A
`traceparent` header on `POST /v1/events` becomes the parent, so your own trace carries
on into Hookline's.

Also on main: **Prometheus metrics** at `GET /metrics` on the API: request latency as
a histogram by method, route template and status (`hookline_http_request_duration_seconds`),
delivery queue depth by state (`hookline_queue_jobs`: waiting, active, delayed for a
retry), `hookline_queue_up` (0 when Redis couldn't be read during the scrape) and the
standard Node.js process metrics. It is open by default, like most scrape targets, and
carries counts and timings only; set `METRICS_TOKEN` to require
`Authorization: Bearer <token>`. The worker exports its own `/metrics` when
`METRICS_PORT` is set (same `METRICS_TOKEN` rule): how long each webhook request took, by
outcome (`hookline_delivery_attempt_duration_seconds`: succeeded, retrying, failed, dead),
and the time from the API accepting an event to a delivery succeeding, queueing and
retries included (`hookline_delivery_latency_seconds`).

Also on main: **partitioned attempt history with retention.** `delivery_attempts`, the
busiest table, is partitioned by month, and the worker drops whole months once they are
older than `DELIVERY_ATTEMPT_RETENTION_DAYS` (default 90, `0` keeps everything) instead of
deleting rows one by one. It also creates the next months ahead of time, every 6 hours;
an attempt for a month without a partition still gets recorded, in a default partition.
Why, and what it costs, is in
[ADR 0002](docs/adr/0002-partition-delivery-attempts-by-month.md).

Not yet: OpenAPI docs. The delivery guarantee, the retry policy and
their known gaps are written up in
[ADR 0001](docs/adr/0001-at-least-once-delivery-and-retry-policy.md).

## Architecture

```mermaid
flowchart LR
    App[Your app] -- "POST /v1/events<br/>Bearer hl_live_…" --> API[API<br/>NestJS]
    API -- "event + deliveries<br/>(one transaction)" --> PG[(Postgres 16)]
    API -- "enqueue delivery id<br/>(after commit)" --> Redis[(Redis 7<br/>BullMQ)]
    Redis --> Worker[Worker]
    Worker -- "load event, endpoint, secret" --> PG
    Worker -- "signed POST<br/>10 s timeout" --> Endpoint[Subscriber endpoint]
    Worker -- "attempt + status" --> PG
```

The API never sends webhooks itself. It writes the event and its deliveries, commits,
and only then puts the delivery ids on a BullMQ queue. The worker loads everything
it needs from Postgres, signs the body, sends it and records the attempt.

## Results

No measurements yet. A k6 load test and published numbers are planned for v0.3.0;
until then this section stays empty rather than guessed.

## Engineering decisions

- **Postgres is the source of truth, Redis only carries ids.** A job is just
  `{ deliveryId }`, plus W3C trace context when tracing is on. If Redis loses a job, the delivery is still `pending` in Postgres
  and the start-up sweep queues it again. The job id is the delivery id, so the
  sweep can't create duplicates of a job that is still queued.
- **Enqueue after commit, never inside the transaction.** The worker can't pick up a
  delivery whose event row isn't visible yet, and a failed enqueue never rolls back
  an accepted event: it is logged and left for the sweep.
- **At-least-once, not exactly-once.** A worker can crash after the endpoint answered
  but before the attempt is recorded, so the same event can arrive twice. Receivers
  should de-duplicate on `Hookline-Id`, which stays the same on every attempt. The
  reasoning, the retry policy and the known gaps are in
  [ADR 0001](docs/adr/0001-at-least-once-delivery-and-retry-policy.md).
- **Hashed API keys.** Keys are random and high-entropy, so a plain SHA-256 hash is
  enough (no bcrypt cost on every request) and a database leak doesn't leak keys.
- **The signature covers id and timestamp, not just the body.** That stops a captured
  body being replayed under a new id or time. Comparison is constant-time.
- **The worker is careful with responses it doesn't control.** It doesn't follow
  redirects, caps the stored response body at 4 KB and applies one 10 s timeout to
  the whole exchange, body included.
- **The dashboard holds no data of its own.** Server components call the public API
  with the signed-in key, so the dashboard can't see anything an API client couldn't.
  The key sits in an httpOnly, SameSite=Lax cookie (Secure outside development) for
  eight hours and is checked against `GET /v1/project` on every page load, so revoking
  a key signs its dashboard sessions out too. The trade-off: no server-side session
  store, so signing out only clears that browser's cookie.
- **Tracing by hand, not auto-instrumentation.** Spans are created where the work
  happens (request, accept, enqueue, attempt, POST) with the OpenTelemetry SDK, and
  the trace context rides inside the BullMQ job, so a delivery's retries hours later
  still land in the trace of the request that caused them. Auto-instrumentation would
  add a span per SQL query and Redis command; that detail can be added later, the
  shape of the trace can't. The webhook span records only the receiver's scheme, host
  and port, since paths and query strings are the customer's and may hold tokens.
- **Queue depth is read at scrape time, not counted.** The worker, retries and the
  start-up sweep all move jobs without the API seeing it, so `/metrics` asks BullMQ
  for the counts (one cheap Redis read per state) with a 1 s timeout. If Redis is
  down the scrape still answers, with `hookline_queue_up 0` and no depth series
  rather than a misleading zero. Route labels are templates (`/v1/deliveries/:id`) and
  unmatched paths share one label, so ids and 404 probes can't explode the series count.
- **Delivery timings come from the worker, on a port of its own.** Only the worker sees
  an attempt finish, so it serves its own `/metrics` from a bare `node:http` listener
  (opt-in with `METRICS_PORT`) rather than pushing numbers through Redis to the API.
  Labels are the outcome only, never the endpoint, so the series count stays fixed
  however many customers there are. Event-to-success latency compares Postgres's
  `created_at` with the worker's clock, so it assumes the two are kept in sync (NTP).
- **Old attempts are dropped a month at a time.** Attempts are partitioned by UTC month,
  so retention is a `DROP TABLE` of a whole partition rather than a `DELETE` that leaves
  dead rows for vacuum. The cost: Postgres won't enforce a unique key that leaves out the
  partition column, so "one row per attempt number" now rests on the worker's
  compare-and-set alone. See
  [ADR 0002](docs/adr/0002-partition-delivery-attempts-by-month.md).
- **Hand-rolled input validation.** The API surface is small, so plain functions that
  return every problem at once (400 with `message: string[]`) keep the dependencies
  down and the tests direct.

## Quick start

Needs Node 22, pnpm 10 and Docker.

```sh
cp .env.example .env && pnpm install
pnpm infra:up && pnpm db:migrate
pnpm build && pnpm start
```

That starts Postgres and Redis in Docker, applies the migrations, and runs the API on
<http://localhost:3000> with the worker next to it and the dashboard on
<http://localhost:3001>. Without Docker, leave out
`pnpm infra:up` and point `DATABASE_URL` and `REDIS_URL` in `.env` at your own
Postgres 16 and Redis 7.

### Send your first webhook

In a second terminal, mint a project and key (the key is printed once; only its hash
is stored):

```sh
export HOOKLINE_API_KEY=$(pnpm --silent --filter @hookline/api create-key "Acme")
```

Register an endpoint (any URL that accepts a POST; a local server works) and subscribe
it to an event type. The response includes the endpoint's signing secret, shown only
this once:

```sh
curl -s localhost:3000/v1/endpoints \
  -H "Authorization: Bearer $HOOKLINE_API_KEY" -H "Content-Type: application/json" \
  -d '{"url": "http://localhost:4000/webhooks", "eventTypes": ["order.paid"]}'
```

Send an event:

```sh
curl -s localhost:3000/v1/events \
  -H "Authorization: Bearer $HOOKLINE_API_KEY" -H "Content-Type: application/json" \
  -d '{"type": "order.paid", "payload": {"orderId": "ord_123", "amount": 4200}}'
```

The API answers `202` with the event id and one `pending` delivery per subscribed
endpoint; the worker delivers it a moment later.

To use the dashboard, open <http://localhost:3001> and sign in with the same key: the
endpoint you just registered is listed with its success rate; click it to see the
delivery and its attempts. It talks to the API at `HOOKLINE_API_URL` (default `http://localhost:3000`).

## API overview

Every route except `/health` and `/metrics` needs `Authorization: Bearer <api key>` and only sees the
key's own project. Bodies are JSON; unknown fields are rejected with `400`.

| Method   | Path                              | Purpose                                                                    |
| -------- | --------------------------------- | -------------------------------------------------------------------------- |
| `GET`    | `/health`                         | Liveness check, no auth                                                    |
| `GET`    | `/metrics`                        | Prometheus metrics; `METRICS_TOKEN` as a Bearer token if set               |
| `GET`    | `/v1/project`                     | The project the key belongs to                                             |
| `POST`   | `/v1/endpoints`                   | Register an endpoint; returns its secret once                              |
| `GET`    | `/v1/endpoints`                   | List endpoints                                                             |
| `GET`    | `/v1/endpoints/stats`             | Delivery counts and success rate per endpoint (`?windowHours=24`)          |
| `GET`    | `/v1/endpoints/:id`               | Fetch one endpoint                                                         |
| `PATCH`  | `/v1/endpoints/:id`               | Change `url`, `description`, `eventTypes` or `enabled`                     |
| `POST`   | `/v1/endpoints/:id/rotate-secret` | Issue a new secret; the old one signs too for `overlapSeconds`             |
| `DELETE` | `/v1/endpoints/:id`               | Remove an endpoint and its deliveries                                      |
| `POST`   | `/v1/events`                      | Accept `{ type, payload }` and fan it out (`202 Accepted`)                 |
| `GET`    | `/v1/deliveries`                  | An endpoint's deliveries, newest first (`?endpointId=`, `status`, `limit`) |
| `GET`    | `/v1/deliveries/:id`              | One delivery: request body and every attempt with its response             |
| `POST`   | `/v1/deliveries/:id/replay`       | Queue a `failed` or `dead` delivery again (`202`; `409` otherwise)         |

Endpoint URLs must be `http` or `https` without credentials. Event types are 1–100
characters of letters, digits and `._:-`, starting with a letter or digit; an endpoint
takes 1–50 of them, matched exactly (no wildcards yet). `payload` must be a JSON object.

### What your endpoint receives

```http
POST /webhooks HTTP/1.1
Content-Type: application/json
Hookline-Id: b7b0c4e1-cf2b-489e-a180-91c4d604f63e
Hookline-Timestamp: 1795371404
Hookline-Signature: v1=2d6a6ec9…

{"id":"b7b0c4e1-…","type":"order.paid","createdAt":"2026-11-22T18:16:44.180Z","data":{"amount":4200,"orderId":"ord_123"}}
```

Answer with any `2xx` to mark the delivery `succeeded`.

### Verifying the signature

The signature is the hex HMAC-SHA256 of `{Hookline-Id}.{Hookline-Timestamp}.{raw body}`,
keyed with the full endpoint secret (including `whsec_`). During a secret rotation the
header carries two space-separated `v1=` values, one per secret; accept the request if
any matches. To rotate, call `rotate-secret`, deploy the new secret to your receiver
within the overlap, and the old one simply stops being used when it expires.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function isValid(headers: Record<string, string>, rawBody: string, secret: string) {
  // Refuse anything signed more than five minutes from now, either way.
  const age = Math.abs(Date.now() / 1000 - Number(headers["hookline-timestamp"]));
  if (!(age <= 300)) return false;
  const expected = createHmac("sha256", secret)
    .update(`${headers["hookline-id"]}.${headers["hookline-timestamp"]}.${rawBody}`)
    .digest();
  return (headers["hookline-signature"] ?? "")
    .split(" ")
    .filter((part) => part.startsWith("v1="))
    .map((part) => Buffer.from(part.slice(3), "hex"))
    .some((given) => given.length === expected.length && timingSafeEqual(given, expected));
}
```

Verify against the raw body bytes, before any JSON parsing. The timestamp check limits
replays of a captured request to five minutes; every attempt is signed afresh, so a
retry is never refused for its age. `verify()` in `packages/signing` does the same
checks, with the tolerance adjustable.

## Testing

```sh
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test
```

Unit tests run anywhere. Integration and end-to-end tests use real Postgres and Redis
from `DATABASE_URL` and `REDIS_URL` (never mocks of them) and are skipped locally when
those aren't set; CI runs them against `postgres:16` and `redis:7` service containers.
The end-to-end suite posts an event to the API, lets a real worker deliver it to a
local receiver and checks the signature; a tracing suite follows the same event
through one trace, from the request span to the webhook POST, and the telemetry
package checks a real OTLP/HTTP export. The metrics suite reads queue depth from a real
Redis queue and checks that a scrape still answers when Redis is unreachable; the worker's
metrics are fed from real recorded attempts and scraped over HTTP, token included. The
partition suite upgrades a database with existing attempts through the migration, checks
which partition each row lands in, and covers retention, rows parked in the default
partition and several workers maintaining at once. The dashboard's tests run its API client
against a real local HTTP server, including timeouts and refused connections.

## Project structure

```text
docs/
  adr/        Architecture decision records
  images/     Dashboard screenshots and the demo recording
apps/
  api/        NestJS REST API: auth, endpoints, events, replay, metrics, create-key CLI
  worker/     BullMQ consumer that signs, sends and records attempts; partition upkeep;
              delivery metrics
  dashboard/  Next.js (App Router) dashboard that signs in with an API key
packages/
  db/         Drizzle schema, SQL migrations, migrate CLI and attempt partitions
  queue/      Queue name, job shape and Redis connection shared by API and worker
  signing/    Zero-dependency HMAC-SHA256 sign and verify
  telemetry/  OpenTelemetry set-up, span helpers and trace context for queue jobs
```

## Roadmap

- **v0.3.0, dashboard and observability:** a Next.js dashboard for endpoints and
  attempt timelines, OpenTelemetry tracing, Prometheus metrics, partitioned attempt
  storage and measured load-test results.

## Licence

[MIT](LICENSE)
