# chaos

Failure scenarios and the correctness checker (docs/TESTING.md).

- `src/harness/`: starts the built engine and SDK worker processes, and the ledger: an HTTP service that applies each `Idempotency-Key` once and keeps every call.
- `src/scenarios/`: the workload (each step records its effect in the ledger under `ctx.idempotencyKey`), the checker, and the scenarios: `kill -9` random workers, and a zombie worker paused past its lease. Short versions run in CI; `make chaos-long` runs the PRD's lengths.
- `src/kill-demo/`: the M2 demo. `make demo` (after `make up`) kills a worker with `SIGKILL` in the middle of a step and shows another worker resume the run from the journal, then checks the result.
