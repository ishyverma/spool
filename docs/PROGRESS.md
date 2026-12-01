# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.

M0 is complete apart from a first CI run.

## Next

- M1 step 1: claim query with `SKIP LOCKED` and leases in `engine/src/store/tasks.ts`, proven with many concurrent claimers; record its `EXPLAIN (ANALYZE, BUFFERS)` plan.

## Not verified

- The CI workflow has never run.
- Index usage by real queries: no hot-path query exists yet.

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08). Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- Hours available per day.
