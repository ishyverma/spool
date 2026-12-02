# Progress

## Done

- M0 step 1: pnpm workspace, strict TypeScript, ESLint, Prettier, Vitest, Makefile, CI workflow, validated engine config.
- M0 step 2: Compose with PostgreSQL 18, schema and migrations, lock-protected migration runner, Testcontainers integration tests, `make up`.
- M1 step 1: `claimTasks` (batched `SKIP LOCKED` claims with leases on the database clock) and `releaseExpiredLeases`; 32 concurrent claimers over 2,000 tasks and 8 concurrent reapers; plans in `docs/QUERY_PLANS.md`.
- M1 step 2: `RunService.TriggerRun` over ConnectRPC, Zod validation, typed errors, and a service that writes the idempotency key, run and task in one transaction. 100 concurrent triggers with one key create one run.
- Hardening: property-based, hostile-input, fuzz and chaos tests for everything above (`docs/TESTING.md`). Found and fixed: 8 kinds of client input answered as INTERNAL, JSON `null` rejected, and a driver that could crash or break transactions when a connection drops (D31).
- M1 step 3: runnable engine (`make dev`), validated config, API key, load shedding with 429 and `Retry-After`, graceful shutdown with a drain deadline; tested by spawning the built engine. Verified by hand with curl. `make up` broke in this step (drizzle-kit loaded the full engine config, which requires `SPOOL_API_KEY`) and was fixed with a test that runs the migrate command with only `DATABASE_URL`.
- Audit of M0 and M1 against the PRD: one port for HTTP/1.1, HTTP/2, gRPC and gRPC-Web (D41); outages reported as retryable UNAVAILABLE (D42); configurable, visible pool (D43); `make chaos`; `docs/FAQ.md`; casts and duplicated helpers removed from tests.

- M1 step 4: walking skeleton. Temporary unary `WorkerService.ClaimTasks` and `CompleteTask` (D18). Completion is fenced on owner, attempt and a live lease in one `DELETE ... RETURNING`, and moves the run to succeeded in the same transaction (D47); stale completions are rejected with `FAILED_PRECONDITION` and counted in `spool_fenced_completions_total`. Run status changes follow one table in `domain/run-status.ts`, which the store's UPDATE guard uses too. A test worker triggers, claims, runs a hardcoded step and completes over the real API, including plain HTTP/1.1 JSON. 16 completers racing per lease, and 16 workers with 1 ms zombie leases plus 4 reapers (with and without killed connections) finish every run exactly once by its newest attempt, checked by a database-side ledger. M1 is complete.

- M2 step 1: lease reaper loop. Every engine returns expired leases to the queue every `SPOOL_REAPER_INTERVAL_MS` (500 ms), up to 20 batches per sweep, and counts them in `spool_lease_expired_total` (D50). Outages are logged as warnings and retried on the next tick; other failures as errors. Proven against the built engine: a run whose worker dies is claimed by another worker (attempt 2) within lease + 1 s, the dead worker's late completion is rejected, and SIGTERM still exits 0. Four reapers releasing 400 leases at once release each exactly once; with connections killed every 5 ms, 400 leases arriving in waves are each released once.

- M2 step 2: step journal. `WorkerService.ReportStep` (temporary unary, D18) records one finished step: in one transaction it fences and locks the task, checks the report against the journal (`domain/journal.ts`), appends to `steps`, moves the run to `running` and renews the lease (D51). A repeat of a recorded step is acknowledged without change, so retries after a lost reply are safe; a different name at a recorded `seq` is `STEP_MISMATCH`; a gap is `INVALID_ARGUMENT`. Claims return each run's journal. Every wire error carries a `spool-error-code` header (D52). Proven by 16 concurrent identical or conflicting reports per step, and by 12 workers running five-step runs with leases that expire before and between steps, with and without killed connections: every run finished with each step recorded once, no recorded step was executed again by a later attempt (invariant 4), and every journal handed out was a gap-free prefix. Plans in `docs/QUERY_PLANS.md`.

- M2 step 3: worker stream. `WorkerService.Connect` replaces the unary worker RPCs (D18, D55). The worker sends a hello and pulls tasks as it frees slots; the engine claims only what was pulled and pushes each task with its journal; step reports, completions and heartbeats are answered by request id with an ack or a `Failure` carrying the stable code, and the stream stays open. Heartbeats name the leases they renew and get back the ones that were lost. Streams end cleanly on worker half-close, disconnect or engine shutdown, which stops claiming first (D57). Proven by: never more tasks than pulled, a disconnected worker's run reaching the next worker with its journal, a reconnected worker reporting through a new stream, heartbeats keeping a 3 s step alive under a 1 s lease against the built engine, SIGTERM ending connected streams with exit 0, and six stream workers (two dying mid-run) finishing 60 five-step runs with no over-pull and no recorded step run again, also while the engine's connections are killed.

- M2 step 4: TypeScript SDK (`sdk-ts`, D59–D63). `workflow(name, fn)` and a `Worker` that keeps one stream open, pulls only for free slots (also after a reconnect, and nothing while stopping), heartbeats its leases and runs each task from the top: `ctx.step` answers recorded steps from the journal by position and name, runs new ones, reports them and waits for the ack. A lost lease (from a heartbeat or a reply) aborts `ctx.signal` and stops the run before its next step; a renamed step stops the run with an error before anything runs; requests whose stream dropped are resent on the next connection. `stop()` drains. Proven end to end against the engine: replay skips recorded steps and returns their outputs, a renamed step fails loudly, a stolen or revoked lease stops the workflow before its next step, heartbeats keep a run alive for four leases, a step report and a completion stuck in the database when the engine restarts are resent (the completion logged as possibly applied), and three workers finish 60 three-step runs through three engine restarts with every step executed exactly once. Verified by hand: a worker killed with `kill -9` mid-step, a second worker replaying the run from the journal, and a SIGTERM drain. That check found an engine bug, fixed here: a killed worker's stream was logged as an unhandled error (D64).

- M2 step 5: the kill -9 demo (`make demo`, `chaos/src/kill-demo/`, D65). It starts the built engine and an SDK worker as real processes, triggers a three-step run, kills the worker with `SIGKILL` halfway through the second step, starts a second worker and narrates what happens. Nine checks against the database and the workers' output: the first worker died after step 1 was recorded, the second took over as attempt 2, step 1 was replayed and not executed again, the interrupted step ran again, step 3 ran once, the run succeeded with the right output, the journal holds each step once, the engine logged no errors, and everything shut down cleanly. Runs in CI with a 1 s lease; recovery is asserted under 5 s. The demo fails when replay is removed from the SDK, when the engine stops shipping journals, or when the reaper never runs. M2 is complete.

## Next

- M3 step 1: step failures and retries (F6). A step whose function throws is reported as failed (a new `StepFailure` message recording the error in `step_attempts`); the engine schedules the task again after a full-jitter backoff (`run_after`, base 1 s, cap 10 min) unless the error is non-retryable or `maxAttempts` is used up, in which case the run moves to `failed`. The lease-expiry cap (D9) moves a run that keeps losing its worker to `failed` too. Proof: a flaky step succeeds on a later attempt with its earlier attempts recorded; a non-retryable error fails the run at once; exhausted retries and repeated crashes both end in `failed`; retry delays are spread (property test). Not yet: `ctx.idempotencyKey` and the ledger checker (M3 steps 2 and 3).

## Not verified

- Claiming has not been measured for throughput; plans were taken at 20,000 tasks only.
- Recovery time is lease + reaper interval + the next claim; measured only in a test on a laptop (under 2 s with a 1 s lease), not benchmarked.
- A completion whose reply was lost and is resent gets `LEASE_LOST` even though the first copy committed; the SDK logs it as possibly applied (D62). Completions are not idempotent on the engine side yet.
- A workflow that throws is not reported: its lease expires and the run is tried again, forever, until step failures and the expiry cap arrive (M3).
- Workflow code that ignores `ctx.signal` keeps running after its lease is lost; only its reports are stopped.
- The SDK is not published: it depends on the private `@spool/proto` workspace package (M8).
- Each stream polls for work on its own (every 250 ms when idle); with many idle workers that is one claim query per worker per interval. A shared claimer per engine and LISTEN/NOTIFY wake-ups come with throughput work (M6).
- Tasks claimed for a worker whose connection drops at that moment are not delivered; their leases expire after 30 s.
- A claim ships whole journals: up to 1,000 steps of up to 256 KiB each per run (D53). Large journals are not bounded per response yet.
- `spool_fenced_completions_total` and `spool_lease_expired_total` are counted but not exposed: there is no `/metrics` endpoint until M8 (D48).
- Any API key holder can complete any task by presenting its owner and attempt (D14 single key).
- Postgres restarts are simulated by killing connections, not by restarting the server process.
- `make bench` does not exist yet (D44).
- The lease-expiry cap (D9) is designed but not enforced: nothing fails a task whose worker keeps crashing. A task whose worker keeps crashing is reclaimed forever. It arrives with retries (M3).

## Constraints

- One week from 2026-12-01 (deadline 2026-12-08), about 5 hours a day. Scope: M0–M5 (D22).
- Free services only; laptop benchmarks (D23).

## Open questions

- None.
