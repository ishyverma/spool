# Spool

Durable execution for AI agents on plain Postgres.

**Status: early development.** Runs can be triggered and executed by workers over a bidirectional stream: steps are journalled, leases are kept alive by heartbeats and fenced, a run whose worker dies resumes on another worker with its recorded steps, failed steps are retried with backoff until they succeed or the run fails, and a run can sleep for up to a year with `ctx.sleep()` without holding a worker. The TypeScript SDK runs workflows with `ctx.step()`. See [progress](docs/PROGRESS.md), [decisions](docs/DECISIONS.md), [testing](docs/TESTING.md) and the [FAQ](docs/FAQ.md).

## Run it locally

Requires Node 24, pnpm 12 and Docker.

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

| Variable                    | Default     | Meaning                                                                                                    |
| --------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`              | required    | `postgres://` URL                                                                                          |
| `SPOOL_API_KEY`             | required    | At least 32 characters; clients send `authorization: Bearer <key>`                                         |
| `SPOOL_HOST`                | `127.0.0.1` | Listen address                                                                                             |
| `SPOOL_PORT`                | `7070`      | Listen port; `0` picks a free one                                                                          |
| `SPOOL_MAX_QUEUE_DEPTH`     | `100000`    | Above this many active tasks, triggers get `429` with `Retry-After`                                        |
| `SPOOL_RETRY_AFTER_SECONDS` | `2`         | Value of `Retry-After` when shedding load                                                                  |
| `SPOOL_DB_POOL_SIZE`        | `10`        | Postgres connections per engine process; shown as `spool-engine` in `pg_stat_activity`                     |
| `SPOOL_LEASE_SECONDS`       | `30`        | How long a worker's claim holds a task before another worker may take it                                   |
| `SPOOL_REAPER_INTERVAL_MS`  | `500`       | How often expired leases return to the queue; a crashed worker's run restarts after the lease plus this    |
| `SPOOL_WAKER_INTERVAL_MS`   | `250`       | How often sleeping runs whose time has come are queued again; a sleep ends up to this late                 |
| `SPOOL_POLL_INTERVAL_MS`    | `250`       | How often a connected worker with free slots looks for new work                                            |
| `SPOOL_RETRY_BASE_MS`       | `1000`      | A failed step's first retry waits a random time up to this; each further retry doubles it                  |
| `SPOOL_RETRY_CAP_MS`        | `600000`    | No retry waits longer than this                                                                            |
| `SPOOL_MAX_LEASE_EXPIRIES`  | `5`         | A run whose lease expires this many times in a row without progress fails (its step keeps killing workers) |
| `SPOOL_LOG_LEVEL`           | `info`      | `fatal`, `error`, `warn`, `info`, `debug` or `trace`                                                       |

The engine applies database migrations on start and stops gracefully on `SIGTERM` or `SIGINT`. If the database is unreachable, calls fail with `UNAVAILABLE` (HTTP 503); retry them with the same idempotency key.

## Develop

```sh
make lint typecheck test
make chaos   # only the fault-injection tests, including kill -9 and zombie workers
make chaos-long  # the PRD's long run: kill -9 a worker every 2 s, 1,000 times (about 35 min)
make demo    # the kill -9 demo against `make up`'s database
make down
```
