# Spool 0.2

Milestones M6–M9 of the PRD: throughput, flow control, a Python SDK, a dashboard, observability, and the full chaos matrix. Tag `v0.2.0`. The story of how it got here, with the numbers, is in [WRITEUP.md](WRITEUP.md).

## What is new since 0.1

| PRD | Feature                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M6  | Concurrent request handling per worker stream, group commit of step reports, LISTEN/NOTIFY wake-ups; several engines behind PgBouncer (`make cluster`); `tasks` table hygiene (heartbeats were already one statement per worker, D96) |
| F10 | Concurrency limits per key (`concurrencyKey`, `LimitsService.SetConcurrencyLimit`)                                                                                                                                                    |
| F11 | Token-bucket rate limits for steps and model calls (`rateLimit`, `SetRateLimit`); a waiting run parks instead of holding a worker                                                                                                     |
| F12 | Fair scheduling across tenants: claims take turns, so one tenant's backlog cannot starve the others                                                                                                                                   |
| F14 | `RunService.CancelRun`, and `ReplayRun` from any step with the steps before it copied                                                                                                                                                 |
| F15 | Live run progress over Server-Sent Events (`/v1/runs/{id}/events`), model text included                                                                                                                                               |
| F16 | A run dashboard (`make dashboard`): overview, runs with filters, a run's timeline, cancel and replay                                                                                                                                  |
| M8  | The Python SDK (asyncio): steps, sleeps, event waits, model calls, rate limits and a client                                                                                                                                           |
| M8  | Prometheus metrics (`/metrics`), OpenTelemetry traces (a trace per run), and a Grafana dashboard (`make observe`)                                                                                                                     |
| M9  | The PRD's whole chaos matrix, checked against an independent ledger: workers and engines killed, a zombie, Postgres restarted, network faults, duplicate triggers. In CI on every push, in full nightly                               |

## Measured

On the same laptop as 0.1 (Apple M3, 8 GiB, Postgres 18 in Docker Desktop; [BENCHMARKS.md](BENCHMARKS.md)):

| Measure                               | 0.2                               | 0.1                    |
| ------------------------------------- | --------------------------------- | ---------------------- |
| Sustained throughput, one engine      | 9,907 steps/s                     | 484 steps/s            |
| Enqueue-to-start at 50% load          | p50 5.1 ms, p99 10.2 ms           | p50 141 ms, p99 255 ms |
| Small tenants behind a 100k-run burst | start p50 68 ms, p99 494 ms       | p50 55 s, p99 67 s     |
| Soak at 50% load                      | 7.5 min: no decay; 60 min not run | not measured           |

Both of the PRD's performance targets are met on this laptop. Scale-out across engines is not measurable on one machine (2 engines gave 1.12×).

## Chaos results

Every scenario checks every run against a ledger that sees each step's effect: each run succeeded once with the right output, its journal is complete, each effect is applied exactly once, and none belongs to no step.

| Fault                                                         | Result                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `kill -9` a random worker every 2 s, 1,000 times              | 6–7 kills per CI run, 0 violations; the full run is in the nightly job          |
| `kill -9` an engine replica, 30 times                         | 372 runs, 0 violations; held runs moving again within 1.23 s (bound 2.15 s)     |
| A worker paused past its lease and resumed                    | its late work refused by fencing; its step's effect applied once                |
| 500 ms latency, 5% loss and resets between workers and engine | 175 → 4.3 steps/s; 48 runs correct; every request cut off by a reset resent     |
| Postgres restarted with `docker restart -t 0`, 10 times       | 6,441 committed steps checked, 0 lost; steps again within 45 ms of each restart |
| 100 triggers with one key, an engine killed mid-burst         | one run and one task per key; every answer the same run id                      |

## Guarantees

Unchanged from 0.1: at-least-once execution of each step, with effectively-once effects through `ctx.idempotencyKey`. Never exactly-once.

## Known limits

- One shared API key; tenants are labels, not security boundaries. No TLS: put a TLS proxy in front. `/metrics` needs no key.
- Fairness is exact within one engine's rotation and only roughly fair across several engines; rate limits count requests, not model tokens.
- The SDKs are not published to npm or PyPI; workers run from a clone of the repository.
- Laptop numbers only; the PRD's server-hardware benchmarks and scale-out are not measured.
- The rest are under "Not verified" in [PROGRESS.md](PROGRESS.md).

## Upgrading from 0.1

Migrations are forward-only and applied by the engine on start: 0005–0012 are new (`engine/drizzle`). Upgrade engines and workers together: a 0.1 worker against a 0.2 engine is not tested.
