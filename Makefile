SPOOL_PG_PORT ?= 5432
DATABASE_URL ?= postgres://spool:spool@127.0.0.1:$(SPOOL_PG_PORT)/spool
export SPOOL_PG_PORT DATABASE_URL

COMPOSE = docker compose -f deploy/compose.yaml

.PHONY: install up down migrate generate lint typecheck test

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

lint:
	pnpm lint

typecheck:
	pnpm typecheck

test:
	pnpm test
