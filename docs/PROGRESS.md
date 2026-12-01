# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.

- M1 step 1: `claimTasks` (batched `SKIP LOCKED` claims with leases on the database clock) and `releaseExpiredLeases`; 32 concurrent claimers over 2,000 tasks and 8 concurrent reapers; plans in `docs/QUERY_PLANS.md`.
- M1 step 2: `RunService.TriggerRun` over ConnectRPC (HTTP/2), Zod validation, typed errors, and a service that writes the idempotency key, run and task in one transaction. 100 concurrent triggers with one key create one run.
- Hardening: property-based, hostile-input, fuzz and chaos tests for everything above (`docs/TESTING.md`). Found and fixed: 8 kinds of client input answered as INTERNAL, JSON `null` rejected, and a driver that could crash or break transactions when a connection drops (D31).

## Next

- M1 step 3: runnable engine and API protection. `main.ts` with graceful shutdown on SIGTERM, a build that `node` runs, the static API key (D14), and `429` with `Retry-After` when queue depth passes a configured limit (invariant 9). Proof: requests without the key are rejected; a full queue sheds load; shutdown finishes in-flight requests.
- M1 step 4: a worker that claims a task, runs a hardcoded step and completes it, end to end.

## Not verified

- Claiming has not been measured for throughput; plans were taken at 20,000 tasks only.
- Nothing calls the reaper on a timer yet (M2).
- The engine cannot be started as a process yet, so the API has not been called with curl.
- Postgres restarts are simulated by killing connections, not by restarting the server process.

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08), about 5 hours a day. Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- None.
