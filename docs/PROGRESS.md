# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.

- M1 step 1: `claimTasks` (batched `SKIP LOCKED` claims with leases on the database clock) and `releaseExpiredLeases`; 32 concurrent claimers over 2,000 tasks and 8 concurrent reapers; plans in `docs/QUERY_PLANS.md`.

## Next

- M1 step 2: trigger API. `proto/` with buf, a ConnectRPC `TriggerRun` handler validated by Zod, and a service that writes the idempotency key, run and first task in one transaction (D13 conflict on different input). Proof: 100 concurrent triggers with one key create one run.

## Not verified

- Claiming has not been measured for throughput; plans were taken at 20,000 tasks only.
- Nothing calls the reaper on a timer yet (M2).

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08). Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- Hours available per day.
