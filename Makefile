SPOOL_PG_PORT ?= 5432
DATABASE_URL ?= postgres://spool:spool@127.0.0.1:$(SPOOL_PG_PORT)/spool
export SPOOL_PG_PORT DATABASE_URL

COMPOSE = docker compose -f deploy/compose.yaml

.PHONY: install up down migrate generate proto check-generated build dev lint typecheck test chaos demo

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

# Fails when committed generated code differs from what the sources produce.
check-generated: proto
	git diff --exit-code -- proto/gen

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

# The fault-injection tests alone: database connections killed mid-flight (docs/TESTING.md).
chaos:
	pnpm exec vitest run stress

# The M2 demo: a run loses its worker to kill -9 mid-step and resumes on another worker.
# Needs `make up`; starts its own engine on a free port.
demo:
	pnpm -r run build
	pnpm --filter @spool/chaos demo
