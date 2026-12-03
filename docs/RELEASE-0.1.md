# Spool 0.1

The first release (PRD milestones M0–M5): a durable execution engine for AI agents on PostgreSQL that is correct under failure and measured, before any throughput work. Tag `v0.1.0`.

## What it does

| PRD     | Feature                                                                           | In 0.1 |
| ------- | --------------------------------------------------------------------------------- | ------ |
| F1      | Register workflows from the SDK; trigger runs over HTTP/JSON or gRPC              | Yes    |
| F2      | `ctx.step`: run once, record, return the stored output on replay                  | Yes    |
| F3      | Run-level idempotency key, enforced by the database                               | Yes    |
| F4      | Leases with heartbeats; expired leases return to the queue                        | Yes    |
| F5      | Fencing: completions from a worker that lost its lease are refused                | Yes    |
| F6      | Retries with full-jitter backoff, max attempts, non-retryable errors, dead letter | Yes    |
| F7      | `ctx.idempotencyKey`, the same on every try of a step                             | Yes    |
| F8      | `ctx.sleep` without holding a worker                                              | Yes    |
| F9      | `ctx.waitForEvent` with a timeout; `RunService.SendEvent`                         | Yes    |
| F13     | `ctx.llm`: model, tokens, latency and cost per call                               | Yes    |
| F10–F12 | Concurrency limits, rate limits, fair scheduling                                  | M7     |
| F14–F16 | Cancel and replay, live streaming, dashboard                                      | M8     |
| F17–F19 | Cron, child workflows, retention (P2)                                             | Later  |

Also: a TypeScript SDK; the engine as a Docker image with a quickstart (`make quickstart`, `make hello`); a LangGraph-style example agent (`examples/agent`); a chaos suite (worker `kill -9`, paused zombie workers, killed database connections) checked against an independent ledger on every push; and a load harness (`make bench`).

## Guarantees

At-least-once execution of each step, with effectively-once effects when side effects use `ctx.idempotencyKey`. Never exactly-once. A recorded step is never run again; a step whose report never reached the engine runs again on the next attempt. Every state change is one Postgres transaction, the engine holds no state Postgres does not have, and leases, sleeps and waits use the database clock. The mechanisms and their tests are in [TESTING.md](TESTING.md).

## Measured

On a laptop with Postgres in Docker ([BENCHMARKS.md](BENCHMARKS.md)): 484 steps/s sustained on one engine; enqueue-to-start p50 141 ms and p99 255 ms at 50% load; limited by one WAL flush per step transaction. The PRD's targets (2,000 steps/s, p99 under 50 ms) are not met yet: batching, group commit and LISTEN/NOTIFY wake-ups are M6.

## Known limits

- One shared API key; tenants are labels, not security boundaries. No TLS: put a TLS proxy in front ([README](../README.md#security)).
- Enqueue-to-start has a 250 ms floor from polling, and each step is its own transaction (above).
- Events are kept forever, and `SendEvent` has no idempotency key.
- The SDK is not published to npm; workers run from a clone of the repository.
- No metrics endpoint or tracing yet (counters exist in the engine; M8).
- The rest are listed under "Not verified" in [PROGRESS.md](PROGRESS.md).

## Upgrading

Migrations are forward-only and applied by the engine on start (`engine/drizzle`, 0000–0004). There is no earlier release to upgrade from.
