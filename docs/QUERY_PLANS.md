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

## Watch later

- If many ready tasks belong to workflows no worker serves, the `workflow` filter discards more rows per claim. Revisit when routing is built (D12).
