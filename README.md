# Spool

[![ci](https://github.com/ishyverma/spool/actions/workflows/ci.yml/badge.svg)](https://github.com/ishyverma/spool/actions/workflows/ci.yml) [![chaos](https://github.com/ishyverma/spool/actions/workflows/chaos-nightly.yml/badge.svg)](https://github.com/ishyverma/spool/actions/workflows/chaos-nightly.yml) [![npm](https://img.shields.io/npm/v/spool-sdk?label=npm%20spool-sdk)](https://www.npmjs.com/package/spool-sdk) [![PyPI](https://img.shields.io/pypi/v/spool-sdk?label=pypi%20spool-sdk)](https://pypi.org/project/spool-sdk/)

**Durable execution for AI agents, on plain Postgres.**

An AI agent is a long program that calls slow, flaky and expensive things: models, search APIs, payment providers, and people who take a day to click "approve". Run it as a normal process and every deploy, crash or out-of-memory kill throws its progress away. Worse, it often repeats an effect it already had: a second charge or a second email.

With Spool you write the agent as ordinary async code and wrap each unit of work in `ctx.step`. Every finished step is recorded in Postgres. If a worker dies, another worker picks the run up and recorded steps are not run again. A run can sleep for a year or wait a day for a human, and it holds no process while it waits. Spool needs nothing besides Postgres: no Redis, no Kafka and no separate scheduler.

```ts
import { Worker, workflow } from "spool-sdk";

const research = workflow("research", async (ctx, input: { topic: string }) => {
  const sources = await ctx.step("search", () => search(input.topic));
  const summary = await ctx.llm("summarize", (stream) => summarize(sources, stream));
  const approval = await ctx.waitForEvent("approval", { runId: ctx.runId }, { timeout: "1d" });
  if (approval === null) return { published: false };
  return ctx.step("publish", () => publish(summary, { idempotencyKey: ctx.idempotencyKey }));
});

new Worker({ url: "http://127.0.0.1:7070", apiKey, workflows: [research] }).start();
```

Status: **0.2, early software.** The guarantees below are tested by fault injection in CI. Spool has no production history yet.

**Published:** [`spool-sdk` on npm](https://www.npmjs.com/package/spool-sdk), [`spool-engine` on npm](https://www.npmjs.com/package/spool-engine) and [`spool-sdk` on PyPI](https://pypi.org/project/spool-sdk/).

---

## Why Spool

- **Your agent never starts over.** A crash, deploy or `kill -9` costs you at most the step that was running. Everything before it comes back from the journal in milliseconds.
- **No double charges and no double emails.** Every step gets an idempotency key that stays the same across retries, so payment and email APIs apply the effect once.
- **Just Postgres.** No Redis, no Kafka, no Cassandra, no new cluster to learn. If you can run Postgres, you can run Spool, and you can query your runs with SQL.
- **Built for AI agents.** `ctx.llm` records model, tokens, latency and cost for every call, and streams tokens live to the dashboard. Rate limits keep you inside provider quotas without blocking workers. Waiting a day for a human approval costs nothing.
- **Plain code.** Write ordinary TypeScript or Python with `await ctx.step(...)`. There is no deterministic-replay rulebook, no DSL and no YAML.
- **Proven, not promised.** Every push kills workers, engines and Postgres itself, and an independent ledger checks that no step was lost and no effect happened twice.
- **Fast.** Nearly 10,000 steps a second from one engine on a laptop, with 5 ms from trigger to start.
- **Small enough to read.** The engine is about 7,000 lines of TypeScript, and the worker protocol is one protobuf stream, so SDKs in other languages are easy to add.

## How Spool compares

Every tool here is a good choice for some team. This table shows where Spool sits; check each project's own docs for its current details.

|                                         | **Spool**                                 | Temporal                                      | Inngest / Hatchet / DBOS                         | Celery / BullMQ                             |
| --------------------------------------- | ----------------------------------------- | --------------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| What you operate                        | Postgres and a stateless engine           | A Temporal cluster and its database           | Varies: a hosted service, a server, or a library | A broker (Redis or RabbitMQ) and workers    |
| Programming model                       | Plain async code, steps memoised          | Deterministic workflow code, history replayed | Steps memoised                                   | Single tasks; you chain and checkpoint them |
| Multi-step crash recovery               | Built in                                  | Built in                                      | Built in                                         | Up to you                                   |
| Sleep for days, wait for humans         | Built in, holds no worker                 | Built in                                      | Built in                                         | Up to you                                   |
| LLM calls: tokens, cost, live streaming | Built in (`ctx.llm`)                      | Up to you                                     | Varies                                           | Up to you                                   |
| Correctness checked under chaos         | Every push, against an independent ledger | Mature, long production history               | Varies                                           | Not applicable                              |
| Maturity                                | Early (0.2)                               | Very mature                                   | Mature to growing                                | Very mature                                 |

**Pick Spool** if you already run Postgres, are building AI agents, and want durable execution you can understand end to end. **Pick something else** if you need a battle-tested platform today, many language SDKs, child workflows or a managed cloud: Spool doesn't offer those yet.

---

## Contents

- [Why Spool](#why-spool)
- [How Spool compares](#how-spool-compares)
- [Install](#install)
- [Quickstart in five minutes](#quickstart-in-five-minutes)
- [Writing workflows](#writing-workflows)
- [Architecture](#architecture)
- [How a run works, end to end](#how-a-run-works-end-to-end)
- [Internals](#internals)
- [Guarantees, and what they are not](#guarantees-and-what-they-are-not)
- [Performance](#performance)
- [How it is tested](#how-it-is-tested)
- [API](#api)
- [Observability](#observability)
- [Configuration](#configuration)
- [Security](#security)
- [Repository layout](#repository-layout)
- [Developing Spool](#developing-spool)
- [Limits and what's next](#limits-and-whats-next)
- [Contributing](#contributing)

---

## Install

| What                | Package                                                      | Install                 |
| ------------------- | ------------------------------------------------------------ | ----------------------- |
| Engine (the server) | [`spool-engine`](https://www.npmjs.com/package/spool-engine) | `npx spool-engine`      |
| TypeScript SDK      | [`spool-sdk`](https://www.npmjs.com/package/spool-sdk)       | `npm install spool-sdk` |
| Python SDK          | [`spool-sdk`](https://pypi.org/project/spool-sdk/)           | `pip install spool-sdk` |

The engine and the TypeScript SDK need Node 24 or later. The Python SDK needs Python 3.11 or later. The engine needs PostgreSQL; it is tested on 18.

## Quickstart in five minutes

**1. Start Postgres and the engine.** The engine creates its tables on start.

```sh
docker run -d --name spool-pg -e POSTGRES_USER=spool -e POSTGRES_PASSWORD=spool \
  -p 5432:5432 postgres:18

export SPOOL_API_KEY=$(openssl rand -hex 32)     # any secret of 32+ characters
export DATABASE_URL=postgres://spool:spool@127.0.0.1:5432/spool
npx spool-engine                                  # listens on http://127.0.0.1:7070
```

**2. Write a worker** (in another terminal, with the same `SPOOL_API_KEY`):

```sh
mkdir hello && cd hello && npm init -y && npm pkg set type=module && npm install spool-sdk
```

```js
// worker.js
import { Worker, workflow } from "spool-sdk";

const hello = workflow("hello", async (ctx, input) => {
  const greeting = await ctx.step("greet", () => `Hello, ${input.name}!`);
  await ctx.sleep("10s"); // stop the worker now and start it again: the run carries on
  return ctx.step("farewell", () => `${greeting} Goodbye after a durable nap.`);
});

new Worker({
  url: "http://127.0.0.1:7070",
  apiKey: process.env.SPOOL_API_KEY,
  workflows: [hello],
}).start();
```

```sh
node worker.js
```

**3. Start a run** (in a third terminal):

```sh
curl -H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY" \
  -d '{"tenantId":"acme","workflow":"hello","input":{"name":"Ada"}}' \
  http://127.0.0.1:7070/spool.v1.RunService/TriggerRun
# {"runId":"01a2…","created":true}
```

During the 10-second sleep, press Ctrl+C on the worker, then start it again. The run finishes, and `greet` is not run a second time: its result comes from the journal. To see the journal:

```sh
docker exec spool-pg psql -U spool -c "SELECT seq, name, kind, output FROM steps ORDER BY started_at"
```

**The same worker in Python:**

```python
import asyncio, os
from spool import Context, Worker, workflow

@workflow("hello")
async def hello(ctx: Context, input: dict) -> str:
    greeting = await ctx.step("greet", lambda: f"Hello, {input['name']}!")
    await ctx.sleep("10s")
    return await ctx.step("farewell", lambda: f"{greeting} Goodbye.")

async def main() -> None:
    async with Worker(url="http://127.0.0.1:7070", api_key=os.environ["SPOOL_API_KEY"],
                      workflows=[hello]):
        await asyncio.Event().wait()

asyncio.run(main())
```

### From a clone, with everything included

To run the engine from source and use the dashboard, demos, observability stack and benchmarks, clone the repository. You need Docker, Node 24 and pnpm 12.

```sh
git clone https://github.com/ishyverma/spool && cd spool
make install
make up          # Postgres 18 in Docker on 127.0.0.1:5432, migrated
make dev         # the engine on :7070 with a development key
make hello       # another terminal: the example worker
make dashboard   # another terminal: the run dashboard on http://127.0.0.1:3001
make demo        # a run survives kill -9 of its worker, checked against the database
```

`make quickstart` starts Postgres and the engine together in Docker instead, and needs `SPOOL_API_KEY` in the environment.

---

## Writing workflows

A workflow is an async function. It **runs from the top on every attempt**. Each `ctx.*` call takes the next position (`seq`) in the run's journal:

- If the journal already has a step at that position, the call returns the recorded result and the function inside it is not called.
- Otherwise the function runs, its result is recorded, and the call returns once the engine has acknowledged it.

That gives three rules. Put everything with an effect or a cost inside a step, keep step names and order stable, and await each step before you start the next one.

| Call (TypeScript / Python)                                                  | What it does                                                                                                                                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.step(name, fn, { maxAttempts })` / `ctx.step(name, fn, max_attempts=)` | Runs `fn` once and records its JSON result. If `fn` throws, the step is retried with jittered exponential backoff (3 attempts by default). `NonRetryableError` fails the run at once.                             |
| `ctx.llm(name, fn)`                                                         | A step for a model call. `fn(stream)` returns `{ output, model, inputTokens, outputTokens }`. Spool records the tokens, latency and cost. Text passed to `stream.token()` appears live on the run's event stream. |
| `ctx.sleep(duration)`                                                       | Parks the run for a duration (`"30s"`, `"24h"`, up to 365 days). The run holds no worker, lease or connection while it sleeps.                                                                                    |
| `ctx.waitForEvent(name, match, { timeout })` / `ctx.wait_for_event`         | Parks the run until an event whose payload contains `match` arrives (`SendEvent`), or returns `null` on timeout. Use it for webhooks and human approvals.                                                         |
| `ctx.idempotencyKey` / `ctx.idempotency_key`                                | `"<runId>:<seq>"`, the same on every try of a step. Pass it to payment, email or any other API that deduplicates.                                                                                                 |
| `{ rateLimit: "key" }` / `rate_limit="key"`                                 | Takes a token from that key's bucket before the step runs. If no token is available, the run parks instead of holding the worker.                                                                                 |
| `ctx.signal` / `ctx.stopped`                                                | Aborts when the run stops on this worker because the lease was lost, the run was cancelled or the worker is stopping. Pass it to `fetch` and to long calls.                                                       |

A side effect that must happen once:

```ts
await ctx.step("charge", () =>
  stripe.paymentIntents.create(
    { amount: 4200, currency: "usd", customer },
    { idempotencyKey: ctx.idempotencyKey },
  ),
);
```

[`examples/agent`](examples/agent) is a complete LangGraph-style research agent with a tool loop, model calls and a human approval, running on all of the above (`make agent`). Both SDKs are documented in [`sdk-ts`](sdk-ts/README.md) and [`sdk-py`](sdk-py/README.md).

---

## Architecture

```text
 your app ── HTTP/JSON or gRPC ──┐             ┌── webhooks, approvals (SendEvent)
                                 ▼             ▼
              ┌───────────────────────────────────────────────────┐
              │ Spool engine × N   (TypeScript, stateless)        │
              │  API · claims · group commit · reaper · waker     │
              │  admission · metrics · traces · live event stream │
              └──────────┬─────────────────────────┬──────────────┘
                   SQL   │  LISTEN/NOTIFY          │  one bidirectional stream per worker
              ┌──────────▼──────────┐   ┌──────────▼───────────────────────┐
              │ PostgreSQL          │   │ workers × M  (TS or Python SDK)  │
              │ runs · steps        │   │ replay the journal, run the next │
              │ tasks (hot queue)   │   │ step, heartbeat leases           │
              │ waits · events      │   └──────────┬───────────────────────┘
              │ limits · buckets    │              ▼
              └─────────────────────┘   models, tools, APIs (with ctx.idempotencyKey)
```

There are three kinds of process.

**PostgreSQL** is the only stateful component. It holds every run, the step journal, the queue of runnable work, parked runs, events, and the limits. Every guarantee rests on Postgres transactions and on its clock.

**The engine** is a stateless TypeScript server. Run one, or many behind a load balancer. Any engine can serve any request, and any engine can die at any moment without losing anything, because it holds no state that Postgres does not also have. One port serves HTTP/1.1 JSON (curl, `fetch`, webhook senders), HTTP/2, gRPC and gRPC-Web.

**Workers** are your processes. They run your workflow code using an SDK. A worker opens one long-lived bidirectional stream to an engine and pulls only as many runs as it has free slots. Your code and your secrets never leave your workers. The engine only sees step names, results and errors.

The worker protocol is plain protobuf ([`proto/spool/v1/workers.proto`](proto/spool/v1/workers.proto)), so an SDK in another language only has to speak that one stream.

---

## How a run works, end to end

```text
TriggerRun ──▶ queued ──claim──▶ running ──▶ succeeded
                 ▲                 │   │
                 │      ctx.sleep /│   │ step failed past maxAttempts,
                 │   waitForEvent  ▼   │ NonRetryableError, or lease
                 └── wake ──── sleeping│ expired 5× without progress
                               waiting ▼
                                     failed          (CancelRun ▶ cancelled, from any non-final state)
```

1. **Trigger.** `TriggerRun` inserts a `runs` row and a `tasks` row in one transaction. If an idempotency key is given, a primary key in `idempotency_keys` makes the trigger create at most one run per key. Sending it again returns the same `runId` with `created: false`.
2. **Wake-up.** The trigger sends a `NOTIFY` after its commit. An engine with an idle worker stream hears it and claims at once, so work does not wait for the next poll. Polling every 250 ms remains as a fallback, because notifications can be lost.
3. **Claim.** The engine claims tasks for the stream with `FOR UPDATE SKIP LOCKED`. It sets the lease owner, the lease expiry (database `now()` plus 30 s) and increments `attempt`, the fencing token. It then pushes the task to the worker.
4. **Replay and run.** The worker asks the engine for the run's journal and calls the workflow function from the top. Recorded steps return their stored outputs. The first unrecorded step runs for real.
5. **Report.** The worker sends a `StepReport` with the run, `seq`, step name, output, duration and its `attempt`. The engine records it, but only if the worker still holds the lease for that attempt. The write goes into the next group-commit batch and is acknowledged when that batch commits.
6. **Heartbeat.** While runs are in progress, the worker renews all of its leases with one heartbeat. If a lease is reported lost, the SDK aborts `ctx.signal` and stops that run before its next step.
7. **Park.** `ctx.sleep` and `ctx.waitForEvent` record the step, delete the task and insert a `waits` row. The run now holds no worker, lease or connection. The **waker** loop re-queues the run when its time comes, and `SendEvent` re-queues it when a matching event arrives. The next worker replays the parked step from the journal and continues.
8. **Fail and retry.** A thrown step records a `step_attempts` row and puts the task back with a delay. The delay is random up to `1 s × 2^failures`, capped at 10 minutes (full jitter), so steps that failed together during an outage do not retry together. After `maxAttempts`, or at once for `NonRetryableError`, the run becomes `failed`. That is the dead-letter view.
9. **Crash.** If a worker dies, its leases expire. Every engine runs a **reaper** loop (every 500 ms by default) that returns expired tasks to the queue. Another worker claims the task with a higher `attempt`. If the dead worker comes back and reports, it is refused.
10. **Complete.** The final `Completion` records the output, sets the run `succeeded` and deletes the task, in one transaction.

---

## Internals

### Data model

| Table               | One row per             | Purpose                                                                                                                                                                                                                           |
| ------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`              | workflow execution      | Status, input, output, error, concurrency key, and the run it replays if any. A partial index over failed runs is the dead-letter list.                                                                                           |
| `idempotency_keys`  | (tenant, workflow, key) | Makes a trigger create a run at most once per key. It is a separate table, so uniqueness survives if `runs` is partitioned later.                                                                                                 |
| `steps`             | (run, seq)              | **The journal.** Name, kind (`step`, `llm`, `sleep`, `wait`, `throttle`), output, and model, tokens and cost for model calls. The primary key makes each step recorded at most once.                                              |
| `step_attempts`     | failed attempt          | Append-only history of failures with their errors.                                                                                                                                                                                |
| `tasks`             | runnable or leased run  | **The hot queue.** Queue, tenant, priority, `run_after`, lease owner and expiry, and `attempt` (the fencing token). The row is deleted when its run parks or finishes, so the table stays small however much history accumulates. |
| `waits`             | parked run              | Wake time, or event name with a match and a timeout. A parked run has no task.                                                                                                                                                    |
| `events`            | received event          | Kept, so an event that arrives just before its wait is not lost.                                                                                                                                                                  |
| `event_deliveries`  | (run, event)            | Ensures a run never takes the same event twice.                                                                                                                                                                                   |
| `concurrency_slots` | concurrency key         | `max_running` for a key. What is running is counted from leased tasks when needed, so there is no counter to drift.                                                                                                               |
| `rate_buckets`      | rate-limit key          | A token bucket, refilled lazily on the database clock.                                                                                                                                                                            |
| `run_watches`       | (run, engine)           | Which engine has a live viewer for a run, so model tokens are forwarded only where someone is watching. Rows expire unless renewed.                                                                                               |

Migrations live in [`engine/drizzle`](engine/drizzle). They are forward-only, and the engine applies them on start under an advisory lock, so engines that start together take turns.

### The four mechanisms behind correctness

1. **Claims with `FOR UPDATE SKIP LOCKED`.** Any number of engines claim from one `tasks` table without blocking each other and without claiming the same row twice. A claimer skips rows that others have locked instead of waiting. The cost is that ordering is approximately, not strictly, priority-then-age.
2. **Leases on the database clock.** Lease expiry is computed with Postgres `now()`, never an engine's clock, so clock skew between machines cannot hand one run to two workers.
3. **Fencing.** Every claim increments `attempt`. A report, heartbeat or completion is applied only if the lease owner and the attempt still match and the lease has not expired. Consider a worker that was paused past its lease, wakes up and still believes it holds the run: it gets `FAILED_PRECONDITION`, and the attempt is counted in `spool_fenced_completions_total`.
4. **One transaction per state change.** Recording a step and moving the run to its next state commit together. No network call and no user code ever runs inside a transaction.

### Group commit

At high load, step reports from all worker streams are batched. Up to 100 reports share one transaction of a handful of set-based statements, whatever the batch size. There is no timer: a flush starts as soon as a database connection is free. A lone report at light load therefore waits for nothing, and batches grow on their own as load rises. Reports for the same run never share a batch. Each report gets its own outcome. If the transaction rolls back, every report in it fails and the SDK resends them.

### Fair claims across tenants

One tenant's backlog of 100,000 runs must not delay another tenant's single run. A claim therefore takes turns: it visits the tenants that have queued work in round-robin order, starting after the tenant served last, and takes `⌈limit / tenants⌉` from each. A recursive skip scan on the index `(queue, tenant_id, …)` finds each next tenant with one index probe. The claim's cost follows the claim's size, not the depth of the backlog or the number of tenants.

**Admission** applies the same idea at the door. Past `SPOOL_MAX_QUEUE_DEPTH` active tasks, triggers get `429 Retry-After`, but only for tenants that already hold at least an equal share of the queue. A noisy tenant fills the queue for itself, not for everyone.

### Concurrency limits and rate limits

- **Concurrency limits.** A run may carry a `concurrencyKey`, and `LimitsService.SetConcurrencyLimit` caps how many runs with that key run at once. The claim counts a key's leased tasks without locks and passes over keys that are full, so a tenant at its limit makes no claim wait. Only candidates whose key has a limit take that key's lock and are counted again. When a run of a key finishes or parks, a notification wakes the streams waiting for that key.
- **Rate limits.** `ctx.step(…, { rateLimit: "openai" })` first records a `throttle` step that takes a token from the bucket set with `SetRateLimit(capacity, refillPerSecond)`. Taking the token and recording the step happen in one transaction, so a replay never takes a token twice. Tokens may go negative, which acts as a reservation. If no token is due now, the run parks like a sleep until its turn, instead of holding a worker.

### Events and the race they hide

`waitForEvent` and `SendEvent` can run at the same moment: the run starts waiting just as the event arrives. Without care, each transaction misses the other, and the event is lost. A test without the fix lost 185 to 189 events in 200 races. Both operations therefore take one advisory lock per (tenant, event name). Events are also stored, so a wait that starts later still finds a matching event that arrived after the run began. `event_deliveries` ensures each run uses an event at most once.

### Background loops in every engine

| Loop        | Every  | Does                                                                                                                                            |
| ----------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Reaper      | 500 ms | Returns expired leases to the queue. A run whose lease expires 5 times in a row without progress fails, because its step keeps killing workers. |
| Waker       | 250 ms | Re-queues sleeping runs whose time has come and event waits that timed out.                                                                     |
| Listener    | always | `LISTEN`s for "tasks became claimable" and for live model tokens from other engines.                                                            |
| Queue depth | 1 s    | Measures active tasks for admission and per-tenant shares when the queue is full.                                                               |
| Live runs   | 1 s    | Renews `run_watches` for runs this engine streams to viewers.                                                                                   |

Every engine runs every loop. They are idempotent SQL statements, so several engines running them at once is safe, and no leader election is needed.

### Notifications without a lock storm

`NOTIFY` inside a transaction takes a database-wide lock at commit until the WAL flush, which made commits queue up single file behind the disk. The engine therefore notifies **after** commit, from a separate statement. Notifications are only a hint. Polling is the guarantee, because notifications are lost while a listener is disconnected and do not pass through transaction-mode PgBouncer. Behind PgBouncer, set `SPOOL_DIRECT_DATABASE_URL` for the session that `LISTEN`s and runs migrations.

### Replay, cancel and live progress

- **`ReplayRun(runId, fromSeq)`** creates a new run. It copies steps `0 … fromSeq-1` as recorded and runs step `fromSeq` and the steps after it again. The copied steps get new idempotency keys, and terminal runs are never reopened.
- **`CancelRun`** moves any non-final run to `cancelled` and deletes its task or wait. The worker that holds it is told at its next heartbeat and aborts `ctx.signal`.
- **Live progress** is `GET /v1/runs/{id}/events`, Server-Sent Events. It sends the whole run on every change, then `end`. A model call's text arrives as `token` events while the model produces it. Tokens travel from the worker to its engine, then over `NOTIFY` to whichever engine has a viewer.

### The SDKs

Both SDKs implement the same loop. Each opens one stream, says `Hello` with its workflows and free slots, sends `Pull` as slots free up, replays from the journal and reports steps. The SDKs also:

- **Reconnect** with full-jitter backoff. Runs keep going while disconnected, and reports wait and are **resent until acknowledged** on the next connection, to any engine. Every call is fenced by worker id and attempt, not by stream.
- **Check step names.** If the workflow code changed while a run was in flight and the step at `seq` has a different name, the run stops with `StepMismatchError` before anything runs. The engine also rejects mismatched reports. For safe rollouts, deploy a new workflow name.
- **Drain on stop.** `stop()` takes no new work and lets running runs finish (30 s by default).

---

## Guarantees, and what they are not

**At-least-once execution of each step, with effectively-once effects.** Never exactly-once: nothing that talks over a network can be.

- A run is created at most once per idempotency key (enforced by a primary key).
- A step is recorded at most once (the `(run_id, seq)` primary key).
- A step that was running when its worker died **runs again**. There is no way around that without a two-phase commit with the outside world. What Spool gives you is `ctx.idempotencyKey`, stable across every try, so an API that deduplicates (as payment and email providers do) applies the effect once.
- An external API that accepts no idempotency key can see a repeated effect after a lost reply.

---

## Performance

Measured on one laptop (Apple M3, 8 GiB, Postgres 18 in Docker Desktop) with `make bench`. The raw data for every run is committed in [`bench/results`](bench/results).

| Measure                                  | 0.2                                                              | 0.1                    |
| ---------------------------------------- | ---------------------------------------------------------------- | ---------------------- |
| Sustained throughput, one engine         | **9,907 steps/s**                                                | 484 steps/s            |
| Enqueue-to-start at 50% load             | **p50 5.1 ms, p99 10.2 ms**                                      | p50 141 ms, p99 255 ms |
| Step-to-step ack at 50% load             | p50 5.7 ms, p99 10.5 ms                                          | p50 12 ms, p99 37 ms   |
| 50 small tenants behind a 100k-run burst | start p50 68 ms, p99 494 ms; none shed                           | p50 55 s, p99 67 s     |
| Soak, 7.5 minutes at 50% load            | no throughput decay; `tasks` under 23 MiB while history grew 14× | not measured           |

How it got from 484 to 9,907. Each change was measured on its own commit:

| Change                                  |   Steps/s | Start p50 / p99   | What limited it next                                  |
| --------------------------------------- | --------: | ----------------- | ----------------------------------------------------- |
| Baseline                                |       484 | 141 / 255 ms      | each worker stream answered one request at a time     |
| Answer a stream's requests concurrently |     1,946 | 45 / 102 ms       | five statements and a commit per step, 10 connections |
| Group commit of step reports            |     7,914 | 39 / 108 ms       | the engine's single JavaScript thread                 |
| LISTEN/NOTIFY wake-ups                  | **9,907** | **5.1 / 10.2 ms** | the engine process, at 83% of a core                  |

The soak found two real defects that short benchmarks never showed: commits serialised behind `NOTIFY`'s lock, and a deadlock between heartbeats and report batches that took leases in different orders. Both are fixed: notifications now go out after commit, and every statement locks leases in id order.

These are laptop numbers. They compare with each other, not with servers. Scale-out across machines has not been measured: on one laptop, 2 engines gave 1.12×.

---

## How it is tested

Benchmarks say how fast; they do not say whether the answers are right. The chaos suite ([`chaos/`](chaos)) runs the real engine and real SDK worker processes. Every step writes its effect to a separate **ledger** service under `ctx.idempotencyKey`, the way a payment provider would see it. After each scenario, a checker that does not trust Spool compares the ledger with the database. It checks that every run succeeded once with the right output, that each journal is exactly what the run's input implies, that each step's effect is in the ledger exactly once, and that no effect belongs to no step.

| Fault                                                             | Result                                                                 |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `kill -9` a random worker every 2 s (1,000 times nightly)         | 0 lost steps, 0 duplicate effects                                      |
| `kill -9` an engine replica behind a load balancer                | 30 kills, 372 runs, 0 violations; held runs moving again within 1.23 s |
| A worker paused past its lease (`SIGSTOP`), then resumed          | its late work refused by fencing; its effect applied once              |
| 500 ms latency, 5% loss and connection resets                     | every cut-off request resent; all runs correct                         |
| Postgres restarted with `docker restart -t 0`, 10 times           | 6,441 committed steps checked, 0 lost; steps again within 45 ms        |
| 100 triggers with one idempotency key, an engine killed mid-burst | one run and one task per key; every answer the same run id             |

The short version runs in CI on every push in under three minutes (`make chaos-ci`). The full version runs nightly (`make chaos-long`). Each test was checked by removing the mechanism it protects and watching the test fail. The suite also found real bugs: crashes and transaction leaks in the Postgres driver under killed connections (fixed by upgrading postgres.js to 4.x), the lost-event race described above, and a heartbeat that reported a lease as lost while that run's completion was already committing.

See it yourself:

```sh
make up && make demo
```

```text
  0.9s  worker-a attempt 1: executing fetch-sources
  2.3s  worker-a attempt 1: executing summarize
  2.4s  api       summarization request with key 01a23683-…:1: applied
  3.2s  demo      kill -9 worker-a in the middle of "summarize"; recorded so far: fetch-sources
  5.1s  worker-b attempt 2: fetch-sources returned from the journal, not executed
  5.1s  worker-b attempt 2: executing summarize
  5.1s  api       summarization request with key 01a23683-…:1: duplicate key, not applied again
  6.6s  worker-b attempt 2: executing write-report
  8.2s  client    run succeeded with {"topic":"durable agents","summary":"2 sources on durable agents"}
```

---

## API

Every call is `POST /spool.v1.<Service>/<Method>` with a JSON body and `authorization: Bearer $SPOOL_API_KEY`. The same calls work over gRPC. The services are defined in [`proto/spool/v1`](proto/spool/v1).

| Call                                | Body (main fields)                                                    | Returns                                                        |
| ----------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------- |
| `RunService/TriggerRun`             | `tenantId, workflow, input, idempotencyKey?, concurrencyKey?, queue?` | `runId, created`                                               |
| `RunService/GetRun`                 | `runId`                                                               | the run, every step, every failed attempt, its task or wait    |
| `RunService/ListRuns`               | `tenantId?, status?, workflow?, pageSize?, pageToken?`                | runs newest first (`status: "failed"` is the dead-letter list) |
| `RunService/CancelRun`              | `runId`                                                               | `cancelled, status`                                            |
| `RunService/ReplayRun`              | `runId, fromSeq, idempotencyKey?`                                     | a new `runId`                                                  |
| `RunService/SendEvent`              | `tenantId, name, payload`                                             | `eventId, resumed` (how many waiting runs it woke)             |
| `LimitsService/SetConcurrencyLimit` | `key, maxRunning`                                                     |                                                                |
| `LimitsService/SetRateLimit`        | `key, capacity, refillPerSecond`                                      |                                                                |
| `GET /v1/runs/{id}/events`          | (Server-Sent Events)                                                  | `snapshot` on every change, `token`, then `end`                |
| `GET /metrics`                      | (no key needed)                                                       | Prometheus metrics                                             |

```sh
H=(-H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY")
curl "${H[@]}" -d '{"runId":"01a2…"}' http://127.0.0.1:7070/spool.v1.RunService/GetRun
curl "${H[@]}" -d '{"tenantId":"acme","status":"failed","pageSize":20}' http://127.0.0.1:7070/spool.v1.RunService/ListRuns
curl "${H[@]}" -d '{"runId":"01a2…","fromSeq":2}' http://127.0.0.1:7070/spool.v1.RunService/ReplayRun
curl "${H[@]}" -d '{"tenantId":"acme","name":"approval","payload":{"runId":"01a2…","approved":true}}' \
  http://127.0.0.1:7070/spool.v1.RunService/SendEvent
curl -N -H "authorization: Bearer $SPOOL_API_KEY" http://127.0.0.1:7070/v1/runs/01a2…/events
```

When overloaded, the API answers `RESOURCE_EXHAUSTED` (HTTP 429) with `Retry-After`. When the database is unreachable, it answers `UNAVAILABLE` (HTTP 503). Retry both with the same idempotency key: the trigger may have committed before the connection dropped, and the key makes the retry return that run instead of creating a second one.

---

## Observability

- **Dashboard** (`make dashboard`, [`dashboard/`](dashboard)): an overview of recent runs, runs with filters, each run's timeline with every step's output, attempts and errors, cancel and replay buttons, and live updates, model text included. It has no login, so put it behind your own authentication before exposing it.
- **Prometheus** at `GET /metrics`: queue depth, schedule lag, claim and step durations, retries, fenced completions, expired leases, model tokens and cost, and event-loop delay.
- **OpenTelemetry**: each run is one trace, with a span per step attempt, when `SPOOL_OTLP_TRACES_URL` is set. The trace id is derived from the run id, so every engine and attempt lands in the same trace.
- `make observe` starts Prometheus, Grafana with the Spool dashboard (http://localhost:3000) and Jaeger (http://localhost:16686).

---

## Configuration

The engine is configured with environment variables.

| Variable                       | Default        | Meaning                                                                                                           |
| ------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | required       | `postgres://` URL                                                                                                 |
| `SPOOL_DIRECT_DATABASE_URL`    | `DATABASE_URL` | A direct connection for migrations and LISTEN; set it when `DATABASE_URL` points at PgBouncer in transaction mode |
| `SPOOL_API_KEY`                | required       | At least 32 characters; clients send `authorization: Bearer <key>`                                                |
| `SPOOL_HOST`                   | `127.0.0.1`    | Listen address                                                                                                    |
| `SPOOL_PORT`                   | `7070`         | Listen port; `0` picks a free one                                                                                 |
| `SPOOL_MAX_QUEUE_DEPTH`        | `100000`       | Above this many active tasks, triggers from tenants holding an equal share or more get `429`                      |
| `SPOOL_RETRY_AFTER_SECONDS`    | `2`            | `Retry-After` when shedding load                                                                                  |
| `SPOOL_DB_POOL_SIZE`           | `10`           | Postgres connections per engine                                                                                   |
| `SPOOL_LEASE_SECONDS`          | `30`           | How long a claim holds a task before another worker may take it                                                   |
| `SPOOL_REAPER_INTERVAL_MS`     | `500`          | How often expired leases return to the queue                                                                      |
| `SPOOL_WAKER_INTERVAL_MS`      | `250`          | How often due sleeps are re-queued                                                                                |
| `SPOOL_POLL_INTERVAL_MS`       | `250`          | How often an idle worker stream looks for work, as a fallback to notifications                                    |
| `SPOOL_RETRY_BASE_MS`          | `1000`         | First retry waits a random time up to this; each further retry doubles it                                         |
| `SPOOL_RETRY_CAP_MS`           | `600000`       | No retry waits longer                                                                                             |
| `SPOOL_MAX_LEASE_EXPIRIES`     | `5`            | Lease expiries in a row without progress before the run fails                                                     |
| `SPOOL_MAX_CONNECTIONS`        | `10000`        | TCP connections per engine                                                                                        |
| `SPOOL_MAX_WORKER_STREAMS`     | `1000`         | Worker streams per engine; more are refused and the SDK reconnects elsewhere                                      |
| `SPOOL_LLM_PRICES`             | `{}`           | USD per million tokens, e.g. `{"claude-sonnet-5-5":{"input":3,"output":15}}`                                      |
| `SPOOL_LOG_LEVEL`              | `info`         | `fatal` … `trace`                                                                                                 |
| `SPOOL_EVENT_POLL_INTERVAL_MS` | `500`          | How often a run's event stream checks for changes                                                                 |
| `SPOOL_MAX_EVENT_STREAMS`      | `1000`         | Run event streams per engine                                                                                      |
| `SPOOL_OTLP_TRACES_URL`        | unset          | OTLP/HTTP endpoint for traces, e.g. `http://localhost:4318/v1/traces`                                             |

The engine stops gracefully on `SIGTERM` or `SIGINT`: it stops claiming, drains, then exits. It is also available as a Docker image built from [`deploy/Dockerfile`](deploy/Dockerfile). [`deploy/compose.yaml`](deploy/compose.yaml) has a `cluster` profile with three engines behind PgBouncer (`make cluster`).

---

## Security

Spool is early software; run it on a private network.

- **No TLS.** The engine speaks cleartext HTTP/1.1 and HTTP/2 and listens on `127.0.0.1` by default. To reach it from other machines, put a TLS-terminating proxy that forwards h2c in front of it (Envoy, Caddy, or nginx with `grpc_pass`).
- **One API key, trusted completely.** The key is compared in constant time. Whoever holds it can trigger runs for any tenant. Tenants are labels for fairness and limits, not security boundaries.
- **Bounded.** Requests are capped at 1 MiB and payloads at 256 KiB, and connections and streams per engine are capped. Silent connections are dropped after 10 s and idle ones after 60 s.
- **Data at rest.** Inputs, outputs and error messages are stored as they are and kept until deleted. Errors never include stack traces, and payloads are not logged.

---

## Repository layout

| Path             | What                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engine/`        | The engine (`spool-engine`). `src/transport` is the API and worker streams, `src/services` the use cases, `src/store` the SQL, `src/loops` the background loops, `drizzle/` the migrations |
| `sdk-ts/`        | TypeScript SDK (`spool-sdk` on npm)                                                                                                                                                        |
| `sdk-py/`        | Python SDK (`spool-sdk` on PyPI), asyncio and gRPC                                                                                                                                         |
| `proto/`         | The protobuf API and worker protocol, with generated code                                                                                                                                  |
| `dashboard/`     | Next.js run dashboard                                                                                                                                                                      |
| `examples/hello` | The 15-line quickstart workflow                                                                                                                                                            |
| `examples/agent` | A research agent: tool loop, model calls, human approval                                                                                                                                   |
| `chaos/`         | Fault-injection harness, the ledger and the checker, plus the `kill -9` demo                                                                                                               |
| `bench/`         | Load harness and committed results                                                                                                                                                         |
| `deploy/`        | Dockerfile, Compose (quickstart, cluster, observability), Grafana dashboard                                                                                                                |

---

## Developing Spool

```sh
make install
make up                        # Postgres for development
make lint typecheck test       # everything but the long chaos runs
make chaos-ci                  # the six chaos scenarios at CI length (a few minutes)
make chaos-long                # 1,000 worker kills, 100 engine kills and more (about 45 min)
make py-check py-test          # the Python SDK
make bench SCENARIO=throughput # also latency, scale-out, soak, fairness, agent-realistic, events
make down
```

### Releasing the packages

```sh
pnpm --filter spool-engine publish --access public   # builds and publishes the engine
pnpm --filter spool-sdk publish --access public      # builds and publishes the TS SDK
cd sdk-py && uv build && uv publish                  # the Python SDK (PyPI token in UV_PUBLISH_TOKEN)
```

npm holds a release published with a token as "staged" until you approve it on npmjs.com, and only then does the version appear in the registry. Bump `version` in `engine/package.json`, `sdk-ts/package.json` and `sdk-py/pyproject.toml` together.

The published npm packages include the generated protocol code ([`scripts/vendor-proto.mjs`](scripts/vendor-proto.mjs)), so they depend on nothing private to this repository.

---

## Limits and what's next

- **Not exactly-once**: effects are deduplicated only through APIs that honour idempotency keys.
- **Laptop numbers**: scale-out across machines and a 60-minute soak at 70% load are not measured yet.
- **One API key** and no TLS in the engine itself.
- Fairness is exact within one engine's rotation and approximate across several. Rate limits count requests, not model tokens.
- No data retention policy yet: history is kept until you delete it.
- Next: batched claims, sharding by `hash(tenant_id)` so no transaction crosses shards, and moving large payloads to object storage.

## Contributing

Spool is young, and contributions of every size are welcome: a typo fix, a failing test that shows a bug, a new SDK or a benchmark on real server hardware.

**Good first contributions**

- Try the quickstart and [open an issue](https://github.com/ishyverma/spool/issues) about anything that confused you.
- Add an example: an agent with your favourite model provider, a webhook flow, a scheduled job.
- Improve the dashboard: search, charts, a tenant view.
- Measure Spool on real servers (`make bench`) and share the results.

**Bigger projects**

- An SDK for Go, Rust or Java. The worker protocol is one bidirectional stream: [`proto/spool/v1/workers.proto`](proto/spool/v1/workers.proto). The Python SDK (about 1,600 lines) is a good model.
- Data retention, cron schedules, child workflows, TLS in the engine, per-tenant API keys.
- Scale-out benchmarks across machines, and sharding by tenant.

**How to send a change**

1. Fork the repository and create a branch.
2. `make install && make up`, then make your change with a test. Every behaviour change needs one.
3. Run `make lint typecheck test`, plus `make py-check py-test` if you touched the Python SDK. CI also runs the chaos suite on your pull request.
4. Open a pull request that says what changed and why.

A change to how runs, steps, leases or events are stored or claimed should come with a chaos test that fails without it. That rule is what keeps Spool's guarantees honest.

## License

[Apache-2.0](LICENSE)
