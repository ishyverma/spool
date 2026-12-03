# deploy

Local and deployment configuration.

- `compose.yaml`: Postgres for development (`make up`); the engine under the `quickstart` profile (`make quickstart`); and under the `cluster` profile (`make cluster`), PgBouncer in transaction mode with three engines on ports 7071-7073, each using the pooler for its queries and a direct connection for migrations and LISTEN (`SPOOL_DIRECT_DATABASE_URL`).
- `Dockerfile`: the engine image, built from the repository root (`docker build -f deploy/Dockerfile .`). Multi-stage, production dependencies only, runs as the unprivileged `node` user; configure it with the variables in the main README.
