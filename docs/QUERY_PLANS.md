# Query plans

Plans from `EXPLAIN (ANALYZE, BUFFERS)` for hot queries. Timings come from one run on a laptop and show plan shape, not throughput; benchmarks come later.

Setup: PostgreSQL 18.7 (Docker, default settings), Apple M3, 20,000 tasks over 4 queues and 3 workflows, 20% leased, half of those expired, `VACUUM ANALYZE` before each plan. Each query ran inside `BEGIN ... ROLLBACK`.

## Claim (`claimTasks`), taking turns across tenants (D101)

Setup: the engine's migrations, then two queues: `one` with 20,000 tasks of one tenant, and `mixed` with 100,000 tasks of a tenant queued an hour earlier plus one task each for 50 others; 20% of all tasks leased; `VACUUM ANALYZE`. Each claim ran inside `BEGIN ... ROLLBACK`; "Before" is the previous claim, which took the oldest tasks of the queue, on the same data.

| Queue, claim size           | Buffers | Execution | Before: buffers, execution |
| --------------------------- | ------: | --------: | -------------------------- |
| `one`, 1                    |      45 |   0.46 ms | 38, 0.34 ms                |
| `one`, 64                   |     929 |   1.19 ms | 1,068, 1.52 ms             |
| `mixed`, 1, after `small-7` |      42 |   0.30 ms | not measured               |
| `mixed`, 64 (51 tenants)    |     780 |   1.04 ms | 947, 1.34 ms               |

Plan: the recursive CTE finds each next tenant with one Index Only Scan step on `tasks_fair` (`Index Cond: queue, tenant_id > previous`), about 3 buffers a tenant; `OFFSET 0` fences keep Postgres from inlining the probe, which otherwise ran it about five times per step (562 buffers instead of 158 for 51 tenants). Each tenant's tasks come from an Index Scan on `tasks_fair` with `run_after <= now()` in the index condition, under LockRows. The UPDATE finds the chosen rows on `tasks_pkey`; a small hash join puts the claimed rows back in turn order. No sequential scan in any shape.

With concurrency limits (D103), on the same data plus a queue `keyed` of 20,000 tasks over 20 tenants and 20 keys limited to 10, every key already full: the first statement takes 0.4 to 0.9 ms for one task and 1.4 to 1.6 ms for 64 on `one` and `mixed`, as before within noise; on `keyed` it reads 298 buffers in 1.2 ms, counts each key's leases with an Index Only Scan on `tasks_running_keys`, passes the full keys over and takes no lock. The only new sequential scan is on `concurrency_slots` (20 rows, one buffer).

The earlier finding still holds: an `UPDATE ... FROM` a CTE of picked rows made the planner seq-scan the table (5.2 ms against 0.69 ms for a batch of 100 over 20,000 tasks), so the UPDATE takes its ids with `id = ANY(ARRAY(...))`.

## Lease reaper (`releaseExpiredLeases`, batch of 100)

| Shape                     | Plan for the outer UPDATE  | Execution |
| ------------------------- | -------------------------- | --------- |
| CTE join                  | Seq Scan + Hash Join       | 3.7 ms    |
| Used: `= ANY(ARRAY(...))` | Index Scan on `tasks_pkey` | 0.61 ms   |

Inner select: Index Scan on `tasks_leases`, `Index Cond: (lease_expires_at <= now())`.

## Step report (`reportStep`) and journal (`loadJournals`)

Setup as above, plus 20,000 running runs with 10 steps each (200,000 step rows), all tasks leased.

| Query                                      | Plan                                                                                                                          | Execution |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------- |
| `lockLeasedTask` (fence + `FOR UPDATE`)    | LockRows over Index Scan on `tasks_pkey`; owner, attempt and expiry are filters on one row                                    | 0.10 ms   |
| `journalPosition`                          | Index Only Scan Backward on `steps_run_id_seq_pk` for the max (0 heap fetches), plus a point Index Scan                       | 0.17 ms   |
| `insertStep`                               | Insert                                                                                                                        | 0.12 ms   |
| `markRunRunning` on an already running run | Index Scan on `runs_pkey`, the status filter removes the row: no write                                                        | 0.06 ms   |
| `extendLease`                              | Index Scan on `tasks_pkey`                                                                                                    | 0.07 ms   |
| `loadJournals`, 100 runs (1,000 steps)     | Bitmap Index Scan on `steps_run_id_seq_pk`, Bitmap Heap Scan over 872 blocks, then sort                                       | ~8 ms     |
| `renewLeases` (heartbeat), 3 leases        | Nested Loop: Function Scan on the unnested pairs, Index Scan on `tasks_pkey` per lease; owner, attempt and expiry are filters | 0.03 ms   |
| `renewLeases`, 200 leases                  | Same shape, 200 primary-key lookups                                                                                           | ~1 ms     |

## Step failures and the expiry cap

Same setup, with 1% of tasks at the expiry cap and 2,000 expired leases.

| Query                                                             | Plan                                                                                                                           | Execution  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `releaseExpiredLeases` with the cap as `lease_expiries + 1 < cap` | Bitmap Heap Scan of all 2,000 expired leases, then a sort                                                                      | 1.5–4.8 ms |
| Used: `lease_expiries < cap - 1`                                  | Index Scan on `tasks_leases` in expiry order, stopping at the limit (as with no cap)                                           | 0.72 ms    |
| `failExhaustedLeases`, 100 runs                                   | Bitmap Index Scan on `tasks_leases`, the cap as a filter, sort, primary-key deletes, then a nested loop of `runs_pkey` updates | 0.97 ms    |
| `rescheduleTask`                                                  | Index Scan on `tasks_pkey`                                                                                                     | 0.03 ms    |

The expression form hides the column from the planner's statistics, so it guessed a third of rows would match and switched to reading every expired lease. Comparing the bare column lets it see how few tasks are at the cap.

A step report is five statements on primary keys, about 0.5 ms of execution in one transaction; the round trips will cost more than the queries.

## Watch later

- `loadJournals` touches nearly one heap block per step row (872 blocks for 1,000 rows), because the steps of one run are written at different times and land on different pages. A claim batch of 100 long runs costs milliseconds. If benchmarks show it, ship only journals the worker lacks, or cluster `steps` by run in the history partitions (M6).
- If many ready tasks belong to workflows no worker serves, the `workflow` filter discards more rows per claim. Revisit when routing is built (D12).

## Waker (`wakeDueWaits`, batch of 100)

Setup: PostgreSQL 18.7 (Docker, default settings), Apple M3, 20,000 sleeping runs over 4 queues, 1,039 of them due, the rest due over the next day, `VACUUM ANALYZE` first, inside `BEGIN ... ROLLBACK`.

| Part                | Plan                                                                                                         | Execution |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | --------- |
| Pick due waits      | LockRows over Index Scan on `waits_wake`, `Index Cond: (wake_at <= now())`, `kind` a filter, stopping at 100 |           |
| Delete them (`due`) | Index Scan on `waits_pkey` for the picked ids                                                                |           |
| Requeue the runs    | Nested Loop over `due`, Index Scan on `runs_pkey`; status is a filter                                        |           |
| Insert the tasks    | Hash Join of the two 100-row batches                                                                         |           |
| Whole statement     |                                                                                                              | 0.99 ms   |

Its cost grows with the batch, not with how many runs are asleep: the index scan reads due waits in wake order and stops at the limit.

## Run listings (`listRuns`, page of 50)

Setup: PostgreSQL 18.7 (Docker, default settings), Apple M3, 200,000 runs over 101 tenants (one of them with 200 runs) and 5 workflows, 1% failed and 9% running, `VACUUM ANALYZE` first. `EXPLAIN (ANALYZE, BUFFERS)` of the statement as `listRuns` writes it, fetching 51 rows.

| Filter                | Plan                                                                         | Buffers | Execution |
| --------------------- | ---------------------------------------------------------------------------- | ------: | --------- |
| none                  | Index Scan Backward on `runs_pkey`, stopping at 51                           |       5 | 0.03 ms   |
| tenant (1% of runs)   | Index Scan on `runs_tenant`, `Index Cond: (tenant_id = …)`                   |      54 | 0.19 ms   |
| tenant (0.1% of runs) | Index Scan on `runs_tenant`                                                  |      54 | 0.22 ms   |
| status failed         | Index Scan on the partial `runs_failed` (error IS NOT NULL), status a filter |      53 | 0.13 ms   |
| status running (9%)   | Index Scan Backward on `runs_pkey`, status a filter                          |      13 | 0.08 ms   |

No plan sorts: each index is in the order the page asks for. The first version of both indexes was `id DESC NULLS LAST`, which `ORDER BY id DESC` (nulls first) cannot use; the failed-runs page then read all 2,000 failed runs and sorted them (2,018 buffers, 13 ms). The indexes are now `DESC NULLS FIRST`, as `tasks_fair` already was.

Neither index covers `status`, so a run's status changes stay HOT updates (D110): at 500 runs/s for 10 s, 97.8–98.0% of updates to `runs` were HOT with the indexes and 96.2–98.1% without them, and throughput was the same. A rare status other than failed, on a large table, scans backward until it fills the page.
