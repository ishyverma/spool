# Decisions

Where an entry differs from `AGENT.md` or the PRD, this file wins. All entries dated 2026-12-01 and approved by the project author.

## Toolchain

| #   | Context                                              | Choice                                        | Rejected       | Consequence                                                           |
| --- | ---------------------------------------------------- | --------------------------------------------- | -------------- | --------------------------------------------------------------------- |
| D1  | Node 22 reaches end of life 2027-04-30               | Node 24 LTS                                   | 22, 26         | Replaces the fixed "Node.js 22" decision                              |
| D2  | PostgreSQL 18 is the current major                   | PostgreSQL 18                                 | 17             | Replaces the fixed "PostgreSQL 17" decision; set before any benchmark |
| D3  | typescript-eslint 8.74 supports TypeScript below 6.1 | TypeScript 6.0.3                              | 7.0            | Type-checked lint rules keep working                                  |
| D4  | postgres.js 4.0 (2026-10-29) is a recent rewrite     | postgres 3.4.10                               | 4.x            | Revisit before baseline benchmarks                                    |
| D5  | Drizzle 1.0 is a release candidate                   | drizzle-orm 0.45.4, drizzle-kit 0.31.11       | 1.0 RC         | Migrate later if needed                                               |
| D6  | Open source, patent grant                            | Apache-2.0                                    | MIT            |                                                                       |
| D7  | `spool` is taken on npm and PyPI                     | Workspace packages stay private as `@spool/*` | Publishing now | A publish scope must be chosen before release                         |

## Dependencies

| Package                                     | Why                                                |
| ------------------------------------------- | -------------------------------------------------- |
| `zod`                                       | Validates every external boundary (fixed decision) |
| `typescript`, `@types/node`                 | Compiler and Node types                            |
| `eslint`, `@eslint/js`, `typescript-eslint` | Strict type-checked linting                        |
| `prettier`, `eslint-config-prettier`        | Formatting without rule conflicts                  |
| `vitest`                                    | Test runner (fixed decision)                       |

## Design

| #   | Context                                                                   | Choice                                                                                                                    | Consequence                                                                    |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| D8  | A `failed` row under `PRIMARY KEY (run_id, seq)` blocks the later success | `steps` holds only the final result; append-only `step_attempts` records each failure                                     | Retries are fully visible                                                      |
| D9  | `attempt` was both fencing token and retry count                          | `attempt` fences only; separate per-step failure count; lease expiries are capped                                         | A task that keeps killing workers ends in `failed`                             |
| D10 | The PRD fencing query ignores expiry                                      | Fencing also requires `lease_expires_at > now()`                                                                          | A late worker is rejected even before the reaper runs                          |
| D11 | No wake time column; early events are lost                                | One waits table with `seq` and wake time; `events` table with retention                                                   | Events may arrive before the wait                                              |
| D12 | Routing was undefined                                                     | Unregistered workflows are accepted and queued; queue defaults to `default`; claims filter on workflows a worker declares | A trigger never depends on a live worker                                       |
| D13 | Same idempotency key with different input                                 | Conflict error, using a stored input hash                                                                                 | Caller bugs surface                                                            |
| D14 | No authentication in the PRD                                              | One static API key in v1                                                                                                  | Tenants are not isolated from key holders; a documented limitation             |
| D15 | `ctx.parallel` is P2                                                      | Left out of v1 examples                                                                                                   | Steps are strictly sequential                                                  |
| D16 | Replay from a step vs. append-only journal                                | New run that copies earlier steps                                                                                         | New idempotency keys, so later side effects run again                          |
| D17 | Outputs over 256 KB                                                       | Rejected until object storage exists                                                                                      |                                                                                |
| D18 | M1 needs a worker before the stream protocol                              | Temporary unary claim/complete RPC                                                                                        | Replaced in M2                                                                 |
| D19 | Claims filter by workflow (D12) and events match by tenant                | `tasks.workflow` and `waits.tenant_id` columns                                                                            | Avoids joins on the hot path                                                   |
| D20 | Flow control is not needed before M7                                      | `concurrency_slots` and `rate_buckets` are not created yet                                                                | Added by a later migration                                                     |
| D21 | Engines may migrate at the same moment, which failed in a test            | `applyMigrations` holds a session advisory lock                                                                           | `make migrate` uses drizzle-kit, which takes no lock; for single-developer use |     | D24 | The PRD claim query joined a CTE, which seq-scanned all of `tasks` | `UPDATE ... WHERE id = ANY(ARRAY(... FOR UPDATE SKIP LOCKED))`, then sort the result | 5.2 ms to 0.69 ms at 20k tasks (docs/QUERY_PLANS.md) |
| D25 | Every replica runs the reaper                                             | Reaper also uses `SKIP LOCKED` and counts `lease_expiries`; the loop that calls it and the expiry cap (D9) come in M2     | A tested query, not yet a running loop                                         |     | D26 | Trigger input size was unbounded                                   | Inputs are capped at 256 KiB as JSON; requests at 1 MiB                              | Same cap as step outputs (D17)                       |
| D27 | Bidirectional worker streams need HTTP/2                                  | The engine serves cleartext HTTP/2 only                                                                                   | curl needs `--http2-prior-knowledge`; TLS is left to a proxy                   |
| D28 | Ids and input comparison                                                  | Postgres assigns UUIDv7 run ids and hashes input as normalised jsonb text                                                 | Key order in input does not matter; `1` and `1.0` hash differently             |
| D29 | Connect forwards a raw error's message to the client                      | One interceptor maps typed errors to codes and turns everything else into a logged, bare INTERNAL                         | Unary calls only; streams need the same when added                             |
| D30 | Generated code could drift from `.proto` sources                          | Generated code is committed and CI fails when regenerating changes it                                                     | Readable diffs; no build step for consumers                                    |

## Delivery

| #   | Context                        | Choice                                                                                                                            | Consequence                                                                     |
| --- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| D22 | One-week deadline (2026-12-08) | v0.1 covers M0–M5; M6–M9 come later. Under pressure, cut `waitForEvent`, `ctx.llm` and the demo agent before any correctness test | Replaces the PRD's full scope for v0.1; no PRD throughput target is promised    |
| D23 | No budget for cloud VMs        | Free services only; benchmarks run on a laptop, labelled with full specs                                                          | Replaces the PRD's fixed-VM rule; results are not comparable to server hardware |
