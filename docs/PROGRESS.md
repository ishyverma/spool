# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.
- M1 step 1: `claimTasks` (batched `SKIP LOCKED` claims with leases on the database clock) and `releaseExpiredLeases`; 32 concurrent claimers over 2,000 tasks and 8 concurrent reapers; plans in `docs/QUERY_PLANS.md`.
- M1 step 2: `RunService.TriggerRun` over ConnectRPC, Zod validation, typed errors, and a service that writes the idempotency key, run and task in one transaction. 100 concurrent triggers with one key create one run.
- Hardening: property-based, hostile-input, fuzz and chaos tests for everything above (`docs/TESTING.md`). Found and fixed: 8 kinds of client input answered as INTERNAL, JSON `null` rejected, and a driver that could crash or break transactions when a connection drops (D31).
- M1 step 3: runnable engine (`make dev`), validated config, API key, load shedding with 429 and `Retry-After`, graceful shutdown with a drain deadline; tested by spawning the built engine. Verified by hand with curl. `make up` broke in this step (drizzle-kit loaded the full engine config, which requires `SPOOL_API_KEY`) and was fixed with a test that runs the migrate command with only `DATABASE_URL`.
- Audit of M0 and M1 against the PRD: one port for HTTP/1.1, HTTP/2, gRPC and gRPC-Web (D41); outages reported as retryable UNAVAILABLE (D42); configurable, visible pool (D43); `make chaos`; `docs/FAQ.md`; casts and duplicated helpers removed from tests.

## Next

- M1 step 4: walking skeleton. A temporary unary RPC (D18) for a worker to claim a task and complete it with fencing on owner, attempt and live lease; completing marks the run succeeded and deletes the task in one transaction. A test worker runs a hardcoded step end to end. Proof: a stale or expired completion is rejected and counted, and the run finishes exactly once with concurrent completers.

## Not verified

- Claiming has not been measured for throughput; plans were taken at 20,000 tasks only.
- Nothing calls the reaper on a timer yet (M2).
- Postgres restarts are simulated by killing connections, not by restarting the server process.
- `make bench` does not exist yet (D44).
- The lease-expiry cap (D9) is designed but not enforced: nothing fails a task whose worker keeps crashing. It arrives with retries (M2/M3).

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08), about 5 hours a day. Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- None.
