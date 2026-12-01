# Spool

Durable execution for AI agents on plain Postgres.

**Status: early development.** Runs can be triggered over the API; workers and workflow steps are not built yet. See [progress](docs/PROGRESS.md), [decisions](docs/DECISIONS.md), [testing](docs/TESTING.md) and the [FAQ](docs/FAQ.md).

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

## Configuration

| Variable                    | Default     | Meaning                                                                                |
| --------------------------- | ----------- | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`              | required    | `postgres://` URL                                                                      |
| `SPOOL_API_KEY`             | required    | At least 32 characters; clients send `authorization: Bearer <key>`                     |
| `SPOOL_HOST`                | `127.0.0.1` | Listen address                                                                         |
| `SPOOL_PORT`                | `7070`      | Listen port; `0` picks a free one                                                      |
| `SPOOL_MAX_QUEUE_DEPTH`     | `100000`    | Above this many active tasks, triggers get `429` with `Retry-After`                    |
| `SPOOL_RETRY_AFTER_SECONDS` | `2`         | Value of `Retry-After` when shedding load                                              |
| `SPOOL_DB_POOL_SIZE`        | `10`        | Postgres connections per engine process; shown as `spool-engine` in `pg_stat_activity` |
| `SPOOL_LOG_LEVEL`           | `info`      | `fatal`, `error`, `warn`, `info`, `debug` or `trace`                                   |

The engine applies database migrations on start and stops gracefully on `SIGTERM` or `SIGINT`. If the database is unreachable, calls fail with `UNAVAILABLE` (HTTP 503); retry them with the same idempotency key.

## Develop

```sh
make lint typecheck test
make chaos   # only the fault-injection tests
make down
```
