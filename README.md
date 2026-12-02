# Spool

Durable execution for AI agents on plain Postgres.

**Status: early development.** Runs can be triggered, claimed by a worker, journalled step by step and completed with fencing over a temporary unary worker API; a run whose worker dies resumes on another worker with its recorded steps. The worker stream and SDK (`ctx.step()`) are not built yet. See [progress](docs/PROGRESS.md), [decisions](docs/DECISIONS.md), [testing](docs/TESTING.md) and the [FAQ](docs/FAQ.md).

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

Act as a worker: claim the run, then complete it with the `taskId` and `attempt` the claim returned. A completion from a worker that no longer holds the lease is rejected with HTTP 400 (`failed_precondition`):

```sh
curl -H 'content-type: application/json' \
  -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"workerId":"w1","workflows":["research-agent"],"maxTasks":1}' \
  http://127.0.0.1:7070/spool.v1.WorkerService/ClaimTasks
# {"tasks":[{"taskId":"1","runId":"01a2330f-…","attempt":1,"input":{"topic":"queues"},…}]}

curl -H 'content-type: application/json' \
  -H "authorization: Bearer $(cat ~/.spool-api-key)" \
  -d '{"taskId":"1","workerId":"w1","attempt":1,"output":{"summary":"done"}}' \
  http://127.0.0.1:7070/spool.v1.WorkerService/CompleteTask
```

## Configuration

| Variable                    | Default     | Meaning                                                                                                 |
| --------------------------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`              | required    | `postgres://` URL                                                                                       |
| `SPOOL_API_KEY`             | required    | At least 32 characters; clients send `authorization: Bearer <key>`                                      |
| `SPOOL_HOST`                | `127.0.0.1` | Listen address                                                                                          |
| `SPOOL_PORT`                | `7070`      | Listen port; `0` picks a free one                                                                       |
| `SPOOL_MAX_QUEUE_DEPTH`     | `100000`    | Above this many active tasks, triggers get `429` with `Retry-After`                                     |
| `SPOOL_RETRY_AFTER_SECONDS` | `2`         | Value of `Retry-After` when shedding load                                                               |
| `SPOOL_DB_POOL_SIZE`        | `10`        | Postgres connections per engine process; shown as `spool-engine` in `pg_stat_activity`                  |
| `SPOOL_LEASE_SECONDS`       | `30`        | How long a worker's claim holds a task before another worker may take it                                |
| `SPOOL_REAPER_INTERVAL_MS`  | `500`       | How often expired leases return to the queue; a crashed worker's run restarts after the lease plus this |
| `SPOOL_LOG_LEVEL`           | `info`      | `fatal`, `error`, `warn`, `info`, `debug` or `trace`                                                    |

The engine applies database migrations on start and stops gracefully on `SIGTERM` or `SIGINT`. If the database is unreachable, calls fail with `UNAVAILABLE` (HTTP 503); retry them with the same idempotency key.

## Develop

```sh
make lint typecheck test
make chaos   # only the fault-injection tests
make down
```
