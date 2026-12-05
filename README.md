# Spool

[![ci](https://github.com/ishyverma/spool/actions/workflows/ci.yml/badge.svg)](https://github.com/ishyverma/spool/actions/workflows/ci.yml) [![chaos](https://github.com/ishyverma/spool/actions/workflows/chaos-nightly.yml/badge.svg)](https://github.com/ishyverma/spool/actions/workflows/chaos-nightly.yml)

Durable execution for AI agents on plain Postgres.

**Status: 0.2 ([release notes](docs/RELEASE-0.2.md), [write-up](docs/WRITEUP.md)), early development.** Runs can be triggered and executed by workers over a bidirectional stream: steps are journalled, leases are kept alive by heartbeats and fenced, a run whose worker dies resumes on another worker with its recorded steps, failed steps are retried with backoff until they succeed or the run fails, a run can sleep for up to a year with `ctx.sleep()`, and it can wait for an approval or webhook with `ctx.waitForEvent()`, both without holding a worker. Model calls made with `ctx.llm()` are recorded with their model, tokens, latency and cost. [`examples/agent`](examples/agent/README.md) is a LangGraph-style research agent with a tool loop and a human approval, running on all of it (`make agent`). `make bench SCENARIO=throughput` runs the load harness ([bench](bench/README.md)). The TypeScript SDK runs workflows with `ctx.step()`. See [progress](docs/PROGRESS.md), [decisions](docs/DECISIONS.md), [testing](docs/TESTING.md) and the [FAQ](docs/FAQ.md).

## Quickstart

Needs Docker, Node 24 and pnpm 12. The engine and Postgres run in Docker; the worker is the 15-line [`examples/hello`](examples/hello/src/hello.ts) workflow below.

```sh
git clone https://github.com/ishyverma/spool && cd spool
export SPOOL_API_KEY=$(openssl rand -hex 32)
make quickstart                  # builds the engine image; Postgres + engine on 127.0.0.1:7070
make install && make hello       # terminal 1: a worker running the hello workflow
```

```ts
export const hello = workflow("hello", async (ctx, input: { name: string }) => {
  const greeting = await ctx.step("greet", () => `Hello, ${input.name}!`);
  await ctx.sleep("5s"); // Stop the worker now and start it again: the run carries on.
  return ctx.step("farewell", () => `${greeting} Goodbye after a durable nap.`);
});
```

In a second terminal (with the same `SPOOL_API_KEY`), start a run:

```sh
curl -H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY" \
  -d '{"tenantId":"acme","workflow":"hello","input":{"name":"Ada"}}' \
  http://127.0.0.1:7070/spool.v1.RunService/TriggerRun
```

The worker prints `run sleeping`. Stop it with Ctrl+C during the sleep, run `make hello` again, and it prints `run completed`: the recorded first step is not run again. See the journal with `docker compose -f deploy/compose.yaml exec postgres psql -U spool -c "SELECT seq, name, kind FROM steps ORDER BY started_at"`. Stop everything with `docker compose -f deploy/compose.yaml --profile quickstart down`.

## How it works

```text
 your app ── HTTP/JSON or gRPC ──┐            ┌── webhooks, approvals (SendEvent)
                                 ▼            ▼
              ┌──────────────────────────────────────────────┐
              │ Spool engine × N (TypeScript, stateless)      │
              │  API · claims (SKIP LOCKED) · reaper · waker  │
              └──────────┬──────────────────────┬────────────┘
                 SQL     │                      │  one bidirectional stream per worker
              ┌──────────▼──────────┐   ┌───────▼──────────────────────────┐
              │ PostgreSQL          │   │ workers × M (TypeScript SDK)     │
              │ runs, steps journal │   │ replay the journal, run the next │
              │ tasks (hot queue)   │   │ ctx.step / ctx.llm, heartbeat    │
              │ waits, events       │   └───────┬──────────────────────────┘
              └─────────────────────┘           ▼ tools, models, APIs (with ctx.idempotencyKey)
```

- **At-least-once steps:** every finished step is recorded with the next state change in one Postgres transaction; a run whose worker dies resumes on another from its last recorded step.
- **Fencing:** a worker holds a run under a lease and an attempt number; a late worker whose lease expired is refused, never applied.
- **Effectively-once effects:** `ctx.idempotencyKey` is the same on every try of a step, so an API that deduplicates (payments, email) applies the effect once. Spool does not claim exactly-once execution.
- **Nothing in memory:** the engine keeps no state Postgres does not have; any engine process can die at any time, and leases, sleeps and waits use the database clock.
- **Backpressure:** workers pull only as many runs as they have free slots, and the API sheds load with 429 instead of accepting work it cannot run.
- **Flow control:** claims take turns across tenants, so one tenant's backlog cannot starve the others; a run may carry a `concurrencyKey`, and `LimitsService.SetConcurrencyLimit` caps how many runs of a key run at once; a step or model call with `rateLimit: "<key>"` keeps to a token bucket set with `SetRateLimit`, and a run that must wait for its token parks instead of holding a worker.

## Results

Measured on a laptop (Apple M3, Postgres 18 in Docker Desktop) with `make bench`; method, raw data, every change's effect and what limits each number: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| Measure                                            | Now (`5db3755`)                                                                                                                                                                                        | 0.1 baseline                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Sustained throughput, one engine                   | **9,907 steps/s**                                                                                                                                                                                      | 484 steps/s                                          |
| Enqueue-to-start at 50% load                       | **p50 5.1 ms, p99 10.2 ms**                                                                                                                                                                            | p50 141 ms, p99 255 ms                               |
| Step-to-step ack at 50% load                       | p50 5.7 ms, p99 10.5 ms                                                                                                                                                                                | p50 12 ms, p99 37 ms                                 |
| What limits it                                     | the single engine process (83% of a core at the plateau)                                                                                                                                               | one request at a time per worker stream              |
| Scale-out on one laptop                            | 2 engines: 11,080 steps/s (1.12×); 4 engines lower: one shared machine, and group commit batches thinner per engine                                                                                    | not measured                                         |
| Soak, 7.5 minutes at 50% load                      | no throughput decay; `tasks` under 23 MiB while history grew 14×; tail set by the laptop's swapping (p99 18.6 ms when it swapped least)                                                                | not measured                                         |
| Fairness: 50 small tenants behind a 100k-run burst | start p50 68 ms, p99 494 ms; none shed with the queue full                                                                                                                                             | p50 55 s, p99 67 s; a third shed with the queue full |
| Chaos (CI, every push; in full nightly)            | workers and engines `kill -9`ed, a zombie, Postgres restarted, 500 ms latency with loss and resets, duplicate triggers: 0 lost steps, 0 duplicate effects ([table](docs/RELEASE-0.2.md#chaos-results)) | worker kills and zombies                             |

Both PRD performance targets are met on this laptop: 2,000 steps/s, and enqueue-to-start p50 under 10 ms and p99 under 50 ms at 50% load. Not yet measured: the PRD's 60-minute soak at 70% load, and scale-out on separate machines.

## Run from source

Requires Node 24, pnpm 12 and Docker. The engine runs from source against Postgres in Docker:

```sh
make install
make up      # Postgres 18 on 127.0.0.1:5432
make dev     # engine on http://127.0.0.1:7070; keeps running until Ctrl+C
```

`make dev` uses the development-only key `dev-only-key-not-for-production-use`. To use your own (at least 32 characters), keep it in a file outside the repository so every terminal can read it:

```sh
openssl rand -hex 32 > ~/.spool-api-key && chmod 600 ~/.spool-api-key
SPOOL_API_KEY=$(cat ~/.spool-api-key) make dev
```

In a second terminal, trigger a run. One port serves HTTP/1.1 JSON (curl, `fetch`, webhook senders), HTTP/2, gRPC and gRPC-Web:

```sh
curl -H 'content-type: application/json' \
  -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"tenantId":"acme","workflow":"research-agent","input":{"topic":"queues"},"idempotencyKey":"demo-1"}' \
  http://127.0.0.1:7070/spool.v1.RunService/TriggerRun
# {"runId":"01a2330f-…","created":true}   sending it again returns the same run with "created":false
```

Look at it, or at every run of a tenant, newest first; `status: "failed"` is the dead-letter view:

```sh
curl -H 'content-type: application/json' -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"runId":"01a2330f-…"}' http://127.0.0.1:7070/spool.v1.RunService/GetRun
# the run, its input and output, every recorded step, every failed attempt, and its task or wait
curl -H 'content-type: application/json' -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"tenantId":"acme","status":"failed","pageSize":20}' http://127.0.0.1:7070/spool.v1.RunService/ListRuns
curl -H 'content-type: application/json' -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"runId":"01a2330f-…"}' http://127.0.0.1:7070/spool.v1.RunService/CancelRun
# {"cancelled":true,"status":"cancelled"}   a worker running it stops at its next heartbeat
curl -H 'content-type: application/json' -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"runId":"01a2330f-…","fromSeq":2}' http://127.0.0.1:7070/spool.v1.RunService/ReplayRun
# {"runId":"01a23411-…","created":true}   a new run: steps 0 and 1 copied as recorded, step 2 on run again
```

Follow a run live, as Server-Sent Events: the whole run on every change, then `end` ([D113](docs/DECISIONS.md)):

```sh
curl -N -H "authorization: Bearer $(cat ~/.spool-api-key)" http://127.0.0.1:7070/v1/runs/01a2330f-…/events
# event: snapshot
# data: {"run":{"runId":"01a2330f-…","status":"running",…},"steps":[{"seq":0,"name":"plan",…}],…}
```

A model call's text shows up there too, as the model produces it, when the step passes it on ([D114](docs/DECISIONS.md)):

```ts
const draft = await ctx.llm("draft", async (stream) => {
  let text = "";
  for await (const chunk of model.stream(prompt)) {
    stream.token(chunk); // event: token  data: {"seq":1,"text":"…"}
    text += chunk;
  }
  return { output: text, model: "claude-sonnet-5-5", inputTokens, outputTokens };
});
```

Run it with a worker built on the [TypeScript SDK](sdk-ts/README.md):

```ts
import { Worker, workflow } from "@spool/sdk";

const research = workflow("research-agent", async (ctx, input: { topic: string }) => {
  const plan = await ctx.step("plan", () => llm.plan(input.topic));
  const notes = await ctx.step("search", () => web.search(plan.query));
  return ctx.step("write", () => llm.write(notes));
});

new Worker({ url: "http://127.0.0.1:7070", apiKey, workflows: [research] }).start();
```

Each step runs once and is recorded; if the worker dies, another one replays the recorded steps from the journal and carries on from the first unrecorded one. Workers talk to the engine over one bidirectional stream (`WorkerService.Connect`, HTTP/2 Connect or gRPC; see [`proto/spool/v1/workers.proto`](proto/spool/v1/workers.proto)), so other languages can implement the protocol.

The same port serves Prometheus metrics at `GET /metrics`, without the key: queue depth, schedule lag, claim and step durations, retries, fenced completions, expired leases and model tokens and cost ([D107](docs/DECISIONS.md)). Each run is also one OpenTelemetry trace, with a span per step attempt, when `SPOOL_OTLP_TRACES_URL` is set ([D108](docs/DECISIONS.md)).

```sh
make observe   # Prometheus, Grafana with the Spool dashboard (http://localhost:3000) and Jaeger (http://localhost:16686)
SPOOL_OTLP_TRACES_URL=http://127.0.0.1:4318/v1/traces make dev   # an engine that sends its traces to that Jaeger
```

Prometheus scrapes `make dev`'s engine on port 7070 and the quickstart and cluster engines in Compose, which send their traces to Jaeger on their own. The dashboard ([`deploy/observability`](deploy/observability)) shows throughput, queue depth, schedule lag, claim and step durations, retries, failures, fencing, model tokens and cost, engine event loop delay and dead tuples in `tasks`.

## See it survive `kill -9`

```sh
make up
make demo
```

The demo starts its own engine on a free port and a worker, triggers a three-step run, kills the worker with `SIGKILL` in the middle of the second step, and starts a second worker. It then checks the database and both workers' output, and exits non-zero if any check fails. Timings vary by machine:

```text
  0.9s  worker-a attempt 1: executing fetch-sources
  2.3s  worker-a attempt 1: executing summarize
  2.4s  api       summarization request with key 01a23683-…:1: applied
  3.2s  demo      kill -9 worker-a in the middle of "summarize"; recorded so far: fetch-sources
  5.1s  worker-b attempt 2: workflow starts from the top
  5.1s  worker-b attempt 2: fetch-sources returned from the journal, not executed
  5.1s  worker-b attempt 2: executing summarize
  5.1s  api       summarization request with key 01a23683-…:1: duplicate key, not applied again
  6.6s  worker-b attempt 2: executing write-report
  8.2s  client    run succeeded with {"topic":"durable agents","summary":"2 sources on durable agents"}
```

The interrupted step runs again: execution is at least once. Its side effect, a call to a paid API, still happens once, because both attempts send the same `ctx.idempotencyKey` and the API deduplicates it. The same demo runs in CI (`chaos/test/kill-demo.test.ts`).

## Configuration

| Variable                       | Default        | Meaning                                                                                                                                                   |
| ------------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | required       | `postgres://` URL                                                                                                                                         |
| `SPOOL_DIRECT_DATABASE_URL`    | `DATABASE_URL` | A direct Postgres connection for migrations and LISTEN, which need a session; set it when `DATABASE_URL` points at PgBouncer in transaction mode          |
| `SPOOL_API_KEY`                | required       | At least 32 characters; clients send `authorization: Bearer <key>`                                                                                        |
| `SPOOL_HOST`                   | `127.0.0.1`    | Listen address                                                                                                                                            |
| `SPOOL_PORT`                   | `7070`         | Listen port; `0` picks a free one                                                                                                                         |
| `SPOOL_MAX_QUEUE_DEPTH`        | `100000`       | Above this many active tasks, triggers get `429` with `Retry-After`: from the tenants holding an equal share or more, so other tenants are still admitted |
| `SPOOL_RETRY_AFTER_SECONDS`    | `2`            | Value of `Retry-After` when shedding load                                                                                                                 |
| `SPOOL_DB_POOL_SIZE`           | `10`           | Postgres connections per engine process; shown as `spool-engine` in `pg_stat_activity`                                                                    |
| `SPOOL_LEASE_SECONDS`          | `30`           | How long a worker's claim holds a task before another worker may take it                                                                                  |
| `SPOOL_REAPER_INTERVAL_MS`     | `500`          | How often expired leases return to the queue; a crashed worker's run restarts after the lease plus this                                                   |
| `SPOOL_WAKER_INTERVAL_MS`      | `250`          | How often sleeping runs whose time has come are queued again; a sleep ends up to this late                                                                |
| `SPOOL_POLL_INTERVAL_MS`       | `250`          | How often a connected worker with free slots looks for new work                                                                                           |
| `SPOOL_RETRY_BASE_MS`          | `1000`         | A failed step's first retry waits a random time up to this; each further retry doubles it                                                                 |
| `SPOOL_RETRY_CAP_MS`           | `600000`       | No retry waits longer than this                                                                                                                           |
| `SPOOL_MAX_LEASE_EXPIRIES`     | `5`            | A run whose lease expires this many times in a row without progress fails (its step keeps killing workers)                                                |
| `SPOOL_MAX_CONNECTIONS`        | `10000`        | TCP connections one engine holds at once; more are closed on arrival                                                                                      |
| `SPOOL_MAX_WORKER_STREAMS`     | `1000`         | Worker streams one engine serves at once; more are refused with `TOO_MANY_STREAMS` and the SDK reconnects later                                           |
| `SPOOL_LLM_PRICES`             | `{}`           | Prices for `ctx.llm` steps, USD per million tokens: `{"claude-sonnet-5-5":{"input":3,"output":15}}`. A model without a price is recorded with no cost     |
| `SPOOL_LOG_LEVEL`              | `info`         | `fatal`, `error`, `warn`, `info`, `debug` or `trace`                                                                                                      |
| `SPOOL_EVENT_POLL_INTERVAL_MS` | `500`          | How often a run's event stream (SSE) looks for a change                                                                                                   |
| `SPOOL_MAX_EVENT_STREAMS`      | `1000`         | Run event streams one engine serves at once; more are refused with 503                                                                                    |
| `SPOOL_OTLP_TRACES_URL`        | unset          | Send one trace per run, a span per step attempt, over OTLP/HTTP (Jaeger or Tempo, e.g. `http://localhost:4318/v1/traces`); unset, nothing is traced       |

The engine applies database migrations on start and stops gracefully on `SIGTERM` or `SIGINT`. If the database is unreachable, calls fail with `UNAVAILABLE` (HTTP 503); retry them with the same idempotency key.

## Security

Spool is early software; run it on a private network. What to know before exposing it:

- **No TLS.** The engine speaks cleartext HTTP/1.1 and HTTP/2 and listens on `127.0.0.1` by default. To reach it from other machines, put a TLS-terminating proxy in front that forwards HTTP/2 cleartext (h2c) to the engine, such as Envoy, Caddy or nginx with `grpc_pass`, and keep `SPOOL_HOST` on a private interface. Without TLS the API key crosses the network in the clear.
- **One API key, trusted completely.** Every call needs `SPOOL_API_KEY`, compared in constant time. Its holder can trigger runs for any tenant and, as a worker, report on any task it holds a lease for. Tenants are labels, not security boundaries (D14): give the key only to your own services and workers.
- **Bounded per engine.** Requests are capped at 1 MiB and payloads at 256 KiB, connections at `SPOOL_MAX_CONNECTIONS` and worker streams at `SPOOL_MAX_WORKER_STREAMS`; triggers are shed with 429 past `SPOOL_MAX_QUEUE_DEPTH`, from the tenants holding an equal share of it or more. Silent connections are dropped after 10 s, idle ones after 60 s.
- **Data at rest.** Run inputs, step outputs and error messages are stored as-is in Postgres, and kept until deleted (retention is planned). Errors never include stack traces, and payloads are not logged.

## Develop

```sh
make lint typecheck test
make chaos   # only the fault-injection tests, including kill -9 and zombie workers
make chaos-ci    # the six chaos scenarios at CI length (a few minutes)
make chaos-long  # the PRD's long runs: 1,000 worker kills, 100 engine kills and more (about 45 min)
make demo    # the kill -9 demo against `make up`'s database
make down
```
