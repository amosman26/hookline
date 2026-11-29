# Changelog

All notable changes to Hookline are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-11-29

Reliability and security: failed deliveries are retried, dead-lettered and replayable,
producers can retry safely, and receivers get replay protection and secret rotation.

### Added

- Retries for timeouts, network errors, 408, 429 and 5xx, with exponential backoff and
  full jitter: after failed attempt _n_ the wait is a random time up to
  `min(6 h, 5 s × 2^(n-1))`, or longer if the response sends `Retry-After` (seconds or
  an HTTP date), still capped at 6 hours. Any other 4xx, a 3xx and a disabled endpoint
  fail the delivery at once.
- Dead-lettering: a delivery still failing in a retryable way after 12 attempts becomes
  `dead`, kept apart from `failed` (refused by the receiver), and the worker logs it as
  a warning.
- `POST /v1/deliveries/:id/replay` puts a `failed` or `dead` delivery back in the queue
  with a fresh budget of 12 attempts (`202`). Other states and disabled endpoints get
  `409`. Attempt numbers keep rising, so the full history stays on one delivery, and the
  event keeps its `Hookline-Id`.
- `Idempotency-Key` header on `POST /v1/events`: a repeat with the same key, type and
  payload returns the original event (`202`, `Idempotent-Replayed: true`) and stores and
  queues nothing; reusing a key for a different event is `422`. Concurrent repeats
  produce one event.
- `POST /v1/endpoints/:id/rotate-secret` issues a new signing secret and keeps the old
  one signing alongside it for an overlap window (`overlapSeconds`, default 24 hours,
  0 to 7 days). At most two secrets are active; endpoint responses show
  `previousSecretExpiresAt` during the overlap.
- Migrations `0003_delivery_chain_start` and `0004_endpoint_previous_secret`.
- ADR 0001, recording the at-least-once guarantee, the retry policy and their known gaps.

### Security

- `verify()` in `@hookline/signing` rejects a `Hookline-Timestamp` more than five
  minutes from the verifier's clock, in either direction (`toleranceSeconds`, `now`).
  The README's verification example has the same check.
- Per-API-key rate limit on `POST /v1/events`: a fixed window counted in Redis, 600
  requests a minute by default (`INGEST_RATE_LIMIT`, `INGEST_RATE_WINDOW_SECONDS`; `0`
  turns it off). Responses carry `RateLimit-*` headers; over the limit the API answers
  `429` with `Retry-After`. It fails open after 500 ms if Redis is unreachable.

### Changed

- A delivery that gets a retryable failure stays `pending` until it succeeds, fails
  permanently or runs out of attempts, instead of becoming `failed` after one try.
- The worker's `User-Agent` is now `Hookline/0.2`.

### Tests

- Worker integration tests for the whole retry chain against a real BullMQ worker: 12
  attempts with the same `Hookline-Id` ending `dead`, a permanent refusal stopping the
  chain, and a duplicate enqueue of a finished delivery sending nothing.

### Known limitations

- No `next_attempt_at` column: if Redis loses a delayed retry, the start-up sweep
  re-queues it early. Pending deliveries are only recovered when the worker starts.
- Idempotency keys don't expire.
- The rate limit's fixed window can admit up to twice the limit around a boundary.
- No dashboard or OpenAPI docs yet; both are planned for 0.3.0.

## [0.1.0] - 2026-11-23

First release: the core path from an accepted event to a signed delivery, with every
attempt recorded.

### Added

- Project API keys (`hl_live_…`) sent as `Authorization: Bearer <key>`; only a SHA-256
  hash of each key is stored. `GET /v1/project` returns the caller's project.
- A `create-key` command that mints a project and its first API key.
- Endpoint registration under `/v1/endpoints` (create, list, fetch, update, delete),
  scoped to the caller's project. Each endpoint subscribes to exact event types and
  gets its own `whsec_…` signing secret, returned only when it is created.
- Event ingestion with `POST /v1/events`: the event and one `pending` delivery per
  enabled, subscribed endpoint are written in a single transaction and queued after
  it commits (`202 Accepted`).
- `@hookline/signing`: HMAC-SHA256 over `{id}.{timestamp}.{body}`, sent as the
  `Hookline-Id`, `Hookline-Timestamp` and `Hookline-Signature` headers, with
  constant-time verification and support for signing with more than one secret.
- A BullMQ worker that delivers queued events with a 10 s timeout, doesn't follow
  redirects, and records every attempt (status code, duration, the first 4 KB of the
  response body, any error). On start-up it re-queues deliveries still pending.
- Postgres 16 schema and Drizzle migrations for projects, API keys, endpoints, events,
  deliveries and delivery attempts.
- Root `build` and `start` scripts; the API, worker and migrations read a root `.env`.
- Docker Compose for Postgres 16 and Redis 7.
- README with a quick start, API overview, signature verification example and an
  architecture diagram.

### Build and CI

- pnpm workspace with strict TypeScript, ESLint and Prettier.
- GitHub Actions runs lint, format check, typecheck and tests on every push, against
  `postgres:16` and `redis:7` service containers.
- Conventional Commits enforced with commitlint and Husky, locally and in CI.
- End-to-end test: an event posted to the API is delivered by a real worker to a local
  receiver and its signature is verified.

### Known limitations

- No retries yet: a non-2xx response or network error marks the delivery `failed`.
- No dead-lettering, replay, idempotency keys, rate limiting or timestamp tolerance in
  the verifier. These are planned for 0.2.0.

[Unreleased]: https://github.com/amosman26/hookline/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/amosman26/hookline/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/amosman26/hookline/releases/tag/v0.1.0
