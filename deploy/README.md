# deploy

Local and deployment configuration.

- `compose.yaml`: Postgres for development (`make up`); the engine under the `quickstart` profile (`make quickstart`); and under the `cluster` profile (`make cluster`), PgBouncer in transaction mode with three engines on ports 7071-7073, each using the pooler for its queries and a direct connection for migrations and LISTEN (`SPOOL_DIRECT_DATABASE_URL`).
- `observability/`: under the `observability` profile (`make observe`), Prometheus (`prometheus.yml`: every engine, `make dev`'s on the host, and postgres_exporter), Grafana with its data sources and the Spool dashboard provisioned from files (`grafana/`), and Jaeger receiving OTLP traces. The engines in Compose send traces to Jaeger; Grafana lets anyone on localhost in as admin, for local use only.
- `Dockerfile`: the engine image, built from the repository root (`docker build -f deploy/Dockerfile .`). Multi-stage, production dependencies only, runs as the unprivileged `node` user; configure it with the variables in the main README.
