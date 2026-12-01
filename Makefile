.PHONY: install lint typecheck test

install:
	pnpm install --frozen-lockfile

lint:
	pnpm lint

typecheck:
	pnpm typecheck

test:
	pnpm test
