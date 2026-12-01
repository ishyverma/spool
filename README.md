# Spool

Durable execution for AI agents on plain Postgres.

**Status: early development.** Runs can be triggered over the API; workers and workflow steps are not built yet. See [progress](docs/PROGRESS.md), [decisions](docs/DECISIONS.md) and [testing](docs/TESTING.md).

## Run it locally

Requires Node 24, pnpm 12 and Docker.

```sh
make install
make up      # Postgres 18 on 127.0.0.1:5432
make dev     # engine on http://127.0.0.1:7070 with a development-only API key
```

Trigger a run (the engine speaks HTTP/2 without TLS, so curl needs `--http2-prior-knowledge`):

```sh
curl --http2-prior-knowledge \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer dev-only-key-not-for-production-use' \
  -d '{"tenantId":"acme","workflow":"research-agent","input":{"topic":"queues"},"idempotencyKey":"demo-1"}' \
  http://127.0.0.1:7070/spool.v1.RunService/TriggerRun
# {"runId":"01a232ef-…","created":true}   sending it again returns the same run with "created":false
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | required | `postgres://` URL |
| `SPOOL_API_KEY` | required | At least 32 characters; clients send `authorization: Bearer <key>` |
| `SPOOL_HOST` | `127.0.0.1` | Listen address |
| `SPOOL_PORT` | `7070` | Listen port; `0` picks a free one |
| `SPOOL_MAX_QUEUE_DEPTH` | `100000` | Above this many active tasks, triggers get `429` with `Retry-After` |
| `SPOOL_RETRY_AFTER_SECONDS` | `2` | Value of `Retry-After` when shedding load |
| `SPOOL_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace` |

The engine applies database migrations on start and stops gracefully on `SIGTERM` or `SIGINT`.

## Develop

```sh
make lint typecheck test
make down
```
