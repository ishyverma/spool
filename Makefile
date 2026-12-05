SPOOL_PG_PORT ?= 5432
DATABASE_URL ?= postgres://spool:spool@127.0.0.1:$(SPOOL_PG_PORT)/spool
export SPOOL_PG_PORT DATABASE_URL
SCENARIO ?= throughput

COMPOSE = docker compose -f deploy/compose.yaml
# Every package's build but the dashboard's, which only `make dashboard` and CI need.
BUILD = pnpm -r --filter '!@spool/dashboard' run build

.PHONY: install up down migrate generate proto check-generated build dev lint typecheck test test-core chaos chaos-ci chaos-long chaos-pg-restart demo agent bench quickstart hello cluster observe dashboard py-check py-test

install:
	pnpm install --frozen-lockfile

up:
	$(COMPOSE) up -d --wait
	$(MAKE) migrate

down:
	$(COMPOSE) down

migrate:
	pnpm --filter @spool/engine db:migrate

generate:
	pnpm --filter @spool/engine db:generate

proto:
	pnpm --filter @spool/proto generate
	cd sdk-py && uv run python -m grpc_tools.protoc -I ../proto --python_out=src \
		--pyi_out=src --grpc_python_out=src ../proto/spool/v1/*.proto

# Fails when committed generated code differs from what the sources produce.
check-generated: proto
	git diff --exit-code -- proto/gen sdk-py/src/spool/v1

# The Python SDK (sdk-py/README.md): lint and strict types, then its tests against the
# built engine and Postgres in a container.
py-check:
	cd sdk-py && uv run ruff check src tests && uv run ruff format --check src tests && uv run mypy

py-test:
	$(BUILD)
	cd sdk-py && uv run pytest

build:
	pnpm --filter @spool/engine build

# Runs the engine against `make up`'s database with a development-only key.
dev: build
	SPOOL_API_KEY=$${SPOOL_API_KEY:-dev-only-key-not-for-production-use} pnpm --filter @spool/engine start

lint:
	pnpm lint

typecheck:
	pnpm typecheck

test:
	pnpm test

# Everything but the process-level chaos scenarios, which CI runs as a job of their own.
test-core:
	pnpm exec vitest run --exclude 'chaos/test/**'

# The PRD's short chaos suite (chaos/test/, a few minutes): workers and engines killed with
# kill -9, a zombie, Postgres restarted, a faulty network and duplicate triggers.
chaos-ci:
	pnpm exec vitest run chaos/test

# The fault-injection tests alone (docs/TESTING.md): database connections killed mid-flight,
# workers killed with kill -9 and paused past their lease, each checked against a ledger.
chaos:
	pnpm exec vitest run stress

# The PRD's long chaos runs against `make up`'s database: kill -9 a random worker every 2 s,
# 1,000 times; an engine replica 100 times; 200 runs over a faulty network; 200 bursts of 100
# duplicate triggers; the zombie. Each checked against the ledger. About 45 minutes.
chaos-long:
	$(BUILD)
	CHAOS_KILL_EVERY_MS=2000 CHAOS_MIN_KILLS=1000 CHAOS_RUNS=60 CHAOS_STEPS=6 \
	CHAOS_STEP_MIN_MS=100 CHAOS_STEP_MAX_MS=1500 CHAOS_SLEEP_MS=500 pnpm --filter @spool/chaos scenario worker-kill
	CHAOS_MIN_KILLS=100 pnpm --filter @spool/chaos scenario engine-kill
	CHAOS_RUNS=200 pnpm --filter @spool/chaos scenario network-faults
	CHAOS_ROUNDS=200 pnpm --filter @spool/chaos scenario duplicate-trigger
	pnpm --filter @spool/chaos scenario zombie

# Restarts `make up`'s Postgres container (docker restart -t 0) 20 times while engines and
# workers run, then checks every run against the ledger. Anything else using that database,
# such as `make dev`, sees the outages too.
chaos-pg-restart:
	$(BUILD)
	CHAOS_PG_CONTAINER=$${CHAOS_PG_CONTAINER:-spool-postgres-1} CHAOS_RESTARTS=20 \
	pnpm --filter @spool/chaos scenario postgres-restart

# The M2 demo: a run loses its worker to kill -9 mid-step and resumes on another worker.
# Needs `make up`; starts its own engine on a free port.
demo:
	$(BUILD)
	pnpm --filter @spool/chaos demo

# The example research agent (examples/agent) as a worker for `make dev`'s engine.
# AGENT_MODEL=claude uses Claude; the default is a free scripted model.
agent:
	$(BUILD)
	SPOOL_URL=$${SPOOL_URL:-http://127.0.0.1:7070} pnpm --filter @spool/example-agent start

# Benchmarks (bench/README.md): SCENARIO=throughput, latency, scale-out, soak, fairness,
# agent-realistic or events, against DATABASE_URL's server, where the harness creates and
# drops one database per point. Postgres CPU is sampled from the BENCH_PG_CONTAINER Docker
# container (default: `make up`'s).
bench:
	$(BUILD)
	BENCH_PG_CONTAINER=$${BENCH_PG_CONTAINER:-spool-postgres-1} pnpm --filter @spool/bench bench $(SCENARIO)

# Postgres and the engine in Docker (README quickstart). Needs SPOOL_API_KEY in the environment.
quickstart:
	$(COMPOSE) --profile quickstart up -d --build --wait

# The quickstart worker (examples/hello) for the engine on SPOOL_URL (default :7070).
hello:
	$(BUILD)
	pnpm --filter @spool/example-hello start

# Three engines behind PgBouncer (ports 7071-7073), sharing make up's Postgres volume.
# Needs SPOOL_API_KEY in the environment.
cluster:
	$(COMPOSE) --profile cluster up -d --build --wait

# Prometheus, Grafana (http://localhost:3000) and Jaeger (http://localhost:16686) beside
# Postgres; add the quickstart or cluster profile for engines in Docker (deploy/README.md).
observe:
	$(COMPOSE) --profile observability up -d --wait

# The run dashboard (dashboard/README.md) on http://127.0.0.1:3001, for `make dev`'s engine;
# SPOOL_URL and SPOOL_API_KEY point it elsewhere.
dashboard:
	NEXT_TELEMETRY_DISABLED=1 pnpm --filter @spool/dashboard dev
