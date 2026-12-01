# Spool

Durable execution for AI agents on plain Postgres.

**Status: early development.** Nothing here runs workflows yet. See [progress](docs/PROGRESS.md) and [decisions](docs/DECISIONS.md).

## Develop

Requires Node 24, pnpm 12 and Docker.

```sh
make install
make up                  # Postgres on 127.0.0.1:5432, migrated
make lint typecheck test
make down
```
