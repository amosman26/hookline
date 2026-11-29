# ADR 0001: At-least-once delivery and the retry policy

- Status: accepted
- Date: 2026-11-29
- Applies to: `apps/worker`, `apps/api` (events, deliveries), `packages/queue`

## Context

Hookline accepts an event from a producer and owes one HTTP request to every enabled
endpoint subscribed to that event type. Endpoints are other people's servers: they go
down, deploy, rate-limit, time out and sometimes answer in ways we can't trust. The
producer has already had a `202 Accepted`, so once an event is stored Hookline is on the
hook for it.

Two questions follow:

1. What guarantee does a receiver get: at-most-once, at-least-once or exactly-once?
2. When an attempt fails, when do we try again, how long do we wait, and when do we stop?

## Decision

### Delivery guarantee: at-least-once

Every subscribed endpoint receives each event **at least once**, and may receive it more
than once. Exactly-once delivery over HTTP to a server we don't control isn't something a
sender can promise: if the endpoint processes the request and the connection drops before
the response reaches us, we can't tell that apart from a request that never arrived.
Hookline chooses to send again rather than risk losing the event.

To make duplicates cheap to handle, the `Hookline-Id` header is the event id and stays the
same on every attempt and every replay. Receivers should de-duplicate on it.

How the pieces give that guarantee:

- **Postgres is the source of truth.** The event and one `pending` delivery per endpoint
  are written in a single transaction. Redis holds only `{ deliveryId }` jobs.
- **Enqueue after commit.** The API queues the jobs only after the transaction commits, so
  the worker never sees a delivery whose event isn't visible yet. If enqueueing fails or
  takes longer than 2 s, the request still succeeds; the deliveries stay `pending`.
- **Recovery sweep.** On start-up the worker re-queues every `pending` delivery. The BullMQ
  job id is the delivery id, so a delivery that is already queued or delayed isn't queued
  twice, and finished jobs are removed so the id is free again later.
- **Compare-and-set on the attempt count.** The worker records each attempt only if the
  delivery is still `pending` with the attempt count it read. If two runs of the same job
  race, one result is kept and the other is dropped. Both may have sent the request, which
  is the duplicate at-least-once allows.

### What counts as retryable

| Outcome of an attempt                                            | Verdict   | Delivery becomes                          |
| ---------------------------------------------------------------- | --------- | ----------------------------------------- |
| 2xx                                                              | success   | `succeeded`                               |
| No response (network error, 10 s timeout), 408, 429, 5xx         | retry     | `pending`, or `dead` when out of attempts |
| Any other status (other 4xx, and 3xx: redirects aren't followed) | permanent | `failed`                                  |
| Endpoint disabled                                                | permanent | `failed`                                  |

The split is about whether the same request could succeed later. A timeout, a 5xx, a 408 or
a 429 says the endpoint is down, slow or busy. Any other 4xx says it understood the request
and refused it, so sending it again would only get the same answer and burn the endpoint's
capacity. A disabled endpoint stays disabled until someone acts, so we don't wait on it.

`failed` means the receiver refused the event; `dead` means we gave up waiting for the
receiver. Keeping them apart tells an operator whether to fix the receiver or to replay.

### Backoff: exponential with full jitter

After failed attempt _n_ (1-based) of a chain, the worker waits a random time between 0 and
`min(6 h, 5 s × 2^(n-1))`. When the response has a `Retry-After` header (seconds or an HTTP
date), the wait is the longer of the two, still capped at 6 hours.

- The ceiling doubles so an endpoint that is struggling gets more room each time.
- Full jitter spreads retries out. When many endpoints fail together (an outage, a deploy),
  they don't all get hit again at the same instant when they come back.
- Honouring `Retry-After` respects an endpoint that tells us how long it needs; the 6-hour
  cap stops a hostile or buggy header from parking a delivery for a year.

### Budget and dead-lettering

A delivery gets **12 attempts** per chain. If the 12th attempt is still retryable, the
delivery becomes `dead` and waits for a person. With the full-jitter ceilings
(5 s, 10 s, 20 s, … 6 h) the 11 waits add up to at most about 2 h 50 min, and on average
about half that, unless `Retry-After` stretches them.

`POST /v1/deliveries/:id/replay` moves a `failed` or `dead` delivery back to `pending` and
starts a new chain with a full budget of 12 (the chain start is stored in
`deliveries.chain_start`). Attempt numbers keep rising across chains, so the attempt history
is never overwritten. Replay refuses a delivery that isn't `failed` or `dead`, or whose
endpoint is disabled.

### Retries live in Postgres, not in BullMQ

The worker doesn't use BullMQ's own `attempts` and `backoff`. Each run of a job makes one
attempt; when deliver() says "retry in _t_ ms", the same job is moved to BullMQ's delayed
set. The attempt count, the chain start and the status are all in Postgres, so a job that
runs twice can't earn a delivery extra attempts, and the job id stays taken while the
delivery waits, so the API and the sweep can't add a second copy.

## Consequences

- Receivers must be idempotent and should de-duplicate on `Hookline-Id`. The README says so.
- A delivery can arrive up to a few hours late before it is dead-lettered. That is the
  trade-off for not giving up on an endpoint that is down for a deploy.
- Duplicates can come from a crash between sending and recording, from two runs of the same
  job racing, and from a replay of a delivery the receiver had in fact processed.

### Known gaps

These are accepted for now and are candidates for later work:

- **No `next_attempt_at` column.** The wait before the next attempt lives only in Redis as a
  delayed job. If Redis loses it, the start-up sweep re-queues the delivery straight away,
  so that attempt comes early instead of after its backoff.
- **Recovery only at start-up.** A delivery whose enqueue failed, or whose job was lost,
  waits until the worker next starts. A periodic sweep would close that window.
- **Database errors inside a run aren't retried.** If deliver() throws (for example,
  Postgres is down), the job fails and is removed; the delivery stays `pending` until the
  next sweep.
- **Idempotency keys never expire.** `Idempotency-Key` values are kept with the event for as
  long as the event exists; there is no TTL yet.
- **The ingestion rate limit is a fixed window.** It can admit up to twice the limit across
  a window boundary, and it fails open when Redis is unreachable, the same choice as
  enqueueing: an accepted event is never lost because Redis is down.
- **Expired previous secrets stay in the row.** After a secret rotation's overlap ends, the
  old secret is ignored but not cleared until the next rotation.

## Alternatives considered

- **At-most-once** (send once, never retry). Simpler, but a single deploy on the receiver's
  side would lose events silently. Not acceptable for webhooks people build workflows on.
- **Retry every non-2xx.** Hammers endpoints that have said no (400, 401, 404, 410) and delays
  the signal that something needs fixing. Failing fast on those is more useful.
- **Fixed or linear backoff.** Easier to reason about, but either retries too often during a
  long outage or waits too long after a short blip, and without jitter, endpoints that fail
  together are retried together.
- **BullMQ's built-in attempts and backoff.** Less code, but the retry state would live in
  Redis, which is not the source of truth here, and a replayed or re-swept job could get a
  fresh budget by accident.
