# FAQ

Honest answers to the hard questions. Where an answer depends on a measurement that has not been made yet, it says so; numbers appear here only after a reproducible benchmark run.

## Is it exactly-once?

No. Nothing that talks over a network can be. Spool gives at-least-once execution with effectively-once effects:

- A run is created at most once per idempotency key, enforced by a primary key in Postgres.
- A step's result is recorded at most once, enforced by the `(run_id, seq)` primary key.
- User code gets a stable key per step, `ctx.idempotencyKey` (`runId:seq`), to pass to external APIs, so a retried charge or email is deduplicated by the API. The kill -9 demo shows it: the interrupted step runs twice, the API sees one key twice and applies it once.

What it cannot cover: an external API that accepts no idempotency key. A retry after a lost reply can repeat that effect.

## How do you know there are no lost steps or duplicate effects?

A chaos harness runs the real engine and SDK worker processes and kills a random worker with `kill -9` at an interval, or freezes one past its lease and resumes it. Every step records its effect with a separate ledger service under `ctx.idempotencyKey`. A checker then compares Spool's database with the ledger for every run: it succeeded with the right output, its journal is complete, and each step's effect is in the ledger exactly once. The same checker covers every fault in the PRD's matrix: workers killed, an engine replica killed behind a load balancer (its runs taken over within the lease plus a second), a paused zombie, Postgres restarted with `docker restart -t 0`, 500 ms latency with loss and connection resets between workers and engine, and 100 concurrent triggers with one key while an engine dies. Short versions run in CI on every push (`make chaos-ci`); the full suite runs nightly (`make chaos-long`, with a worker killed every 2 s 1,000 times, and `make chaos-pg-restart`). Each test was checked by removing the mechanism it protects and seeing it fail ([testing](TESTING.md)).

## What happens if a worker pauses for two minutes and then finishes?

Its lease expires, every engine's reaper loop (every 500 ms by default) returns the task to the queue, another worker claims it, and the claim increments `attempt`, the fencing token. The late worker's completion must match its owner, its attempt and a lease that has not expired; it matches nothing, is discarded, and is counted in `spool_fenced_completions_total`. The worker gets `FAILED_PRECONDITION` and drops the task. With the SDK it usually stops sooner: its next heartbeat names the lease as lost, the run's `ctx.signal` aborts, and the run stops before its next step. The check and the run's move to succeeded are one transaction, so a run can never be finished by an older attempt after a newer one has claimed it; a chaos test with 1 ms leases and killed connections shows this with a database-side ledger.

## Why Postgres and not Redis or Kafka?

One transaction can record a result and change the queue, so state and queue never disagree. `FOR UPDATE SKIP LOCKED` lets many engines claim work without blocking each other. Every team already runs Postgres. The cost is a lower write ceiling than a log or an in-memory store; the plan is batching, then sharding by tenant.

## Where does it break first?

Measured at each stage ([benchmarks](BENCHMARKS.md)). The 0.1 baseline sustained 484 steps/s, bound by each worker stream answering one request at a time, which kept step transactions in progress to four. Answering concurrently raised it to 1,946, where per-step statements and commits through the connection pool became the limit; group commit (one transaction for up to 100 step reports) raised it to 7,914. There the single engine process is the limit (79% of its JavaScript thread, with Postgres at about one of 8 cores), which is the case for running several engines. LISTEN/NOTIFY wake-ups then removed the 250 ms polling floor on enqueue-to-start (p99 10 ms at 50% load) and raised throughput to 9,907 steps/s, still limited by the single engine process.

## How does `SKIP LOCKED` behave under contention?

A claimer passes over rows another transaction has locked instead of waiting. Throughput stays high; the cost is that order is approximately, not strictly, priority-then-age. A test locks one task and shows a claimer takes the next one instead of waiting.

## Why not rely on LISTEN/NOTIFY?

Notifications are lost while a listener is disconnected, `LISTEN` does not work through transaction-mode poolers, and `NOTIFY` takes a global lock at commit. Spool will use it only as a hint to wake up early, with polling as the guarantee. Today each connected worker with free slots polls every 250 ms; the hint comes with throughput work.

## What happens when a step keeps failing?

The failure is recorded with its error, and the run is tried again from that step after a random delay that doubles each time (1 s, capped at 10 min), so steps that failed together during an outage do not retry together. After `maxAttempts` (3 by default, set per step), or at once for a `NonRetryableError`, the run moves to `failed` with the step, the attempt count and the error. A step that kills its worker instead of throwing is caught by the lease: after 5 expiries in a row without progress, the run fails too.

## What if workflow code changes while runs are in flight?

Each step is checked by name at its sequence number. The SDK checks while replaying, before running anything, and stops the run with an error log; the engine also rejects a report whose name differs from the journal with `STEP_MISMATCH` and logs it as an error, instead of handing stored results to the wrong steps. Safe rollouts use a new workflow name or version.

## How do you stop one tenant starving others?

Planned for a later milestone: per-tenant concurrency limits, token-bucket rate limits and claiming round-robin across tenants, proven by a benchmark where one tenant enqueues 100,000 runs.

## What does the API do when it is overloaded or the database is down?

- Too much queued work: `RESOURCE_EXHAUSTED` (HTTP 429) with `Retry-After`. Once the queue is full, only the tenants holding at least an equal share of it are shed, so one tenant's burst does not lock the others out (D102). The limit is checked against a queue depth measured each second, so it is soft by up to one second of triggers, and the tenants still admitted while it is full can take it to under twice the limit.
- Database unreachable: `UNAVAILABLE` (HTTP 503), which clients should retry with the same idempotency key. The trigger may have committed before the connection dropped; the key makes the retry return that run instead of creating a second one. A trigger without a key can be duplicated by such a retry.

## How would you get to 100x?

Batch claims and completions, then shard by `hash(tenant_id)` so a run and all its state live on one shard and no transaction crosses shards. Move large payloads to object storage. Measure before each step.

## How does this compare to Temporal, Inngest, Hatchet or DBOS?

Temporal replays a full event history and requires deterministic workflow code. Spool memoises steps, as Inngest and DBOS do: simpler to write and to run, but step order must be stable. It lacks most of what those projects have: a mature UI, many SDKs, child workflows and production history.

## Why TypeScript for the engine and not Go?

The engine mostly waits on Postgres and the network, and the database is expected to saturate first. That claim still has to be shown with a graph of engine CPU against Postgres CPU. Go would win on per-process overhead and very high stream counts. The engine is stateless, so it scales as one process per core.
