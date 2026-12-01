SPOOL_PG_PORT ?= 5432
DATABASE_URL ?= postgres://spool:spool@127.0.0.1:$(SPOOL_PG_PORT)/spool
export SPOOL_PG_PORT DATABASE_URL

COMPOSE = docker compose -f deploy/compose.yaml

.PHONY: install up down migrate generate proto check-generated lint typecheck test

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

lint:
	pnpm lint

typecheck:
	pnpm typecheck

test:
	pnpm test
