# Query plans

Plans from `EXPLAIN (ANALYZE, BUFFERS)` for hot queries. Timings come from one run on a laptop and show plan shape, not throughput; benchmarks come later.

Setup: PostgreSQL 18.7 (Docker, default settings), Apple M3, 20,000 tasks over 4 queues and 3 workflows, 20% leased, half of those expired, `VACUUM ANALYZE` before each plan. Each query ran inside `BEGIN ... ROLLBACK`.

## Claim (`claimTasks`, batch of 100)

| Shape                                                                     | Plan for the outer UPDATE               | Execution |
| ------------------------------------------------------------------------- | --------------------------------------- | --------- |
| PRD form: `WITH picked AS (...) UPDATE ... FROM picked`                   | Seq Scan on all 20,000 rows + Hash Join | 5.2 ms    |
| Used: `UPDATE ... WHERE id = ANY(ARRAY(...))`, then sort the claimed rows | Index Scan on `tasks_pkey`              | 0.69 ms   |

The inner select in both shapes is an Index Scan on `tasks_ready` with `Index Cond: (queue, run_after <= now())`, in index order with no sort. `lease_owner IS NULL` is implied by the partial index; `workflow` is a filter (76 rows removed for 100 claimed). The final sort of at most one batch restores priority order, which `RETURNING` does not keep.

Why it matters: the hash join reads the whole table on every claim, so its cost grows with the number of tasks rather than with the batch.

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
