# Benchmarks

The baseline: Spool as of M4, measured before any throughput work (PRD stage 0: one transaction per step, one claim per poll). Every number here comes from a run whose raw output is committed under [`bench/results/`](../bench/results/); method and knobs are in [`bench/README.md`](../bench/README.md).

## Setup

|          |                                                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine  | Apple M3, 8 cores, 8 GiB, macOS (darwin 27.2.0, arm64): a laptop, not a server (D23)                                                        |
| Postgres | 18.7 in Docker Desktop (8 CPUs), default settings except `max_connections=500`: `synchronous_commit=on`, `fsync=on`, `shared_buffers=128MB` |
| Engine   | one process on the host, Node 24.22.2, default settings (`SPOOL_DB_POOL_SIZE=10`, `SPOOL_POLL_INTERVAL_MS=250`)                             |
| Workers  | 4 SDK worker processes × 64 slots on the same host, running 10 no-op steps per run                                                          |
| Load     | open-loop HTTP/1.1 JSON triggers from the same host; 10 s per point, 3 runs per point, median kept                                          |

Everything shares one laptop, so the load generator, the workers and the engine compete for its cores, and Postgres's disk is Docker Desktop's virtual disk. Results are comparable with each other, not with server hardware.

## Throughput

`make bench SCENARIO=throughput` on commit `96ab196`: [summary](../bench/results/2026-12-03-throughput-96ab1969d8a3/summary.md), [CSV](../bench/results/2026-12-03-throughput-96ab1969d8a3/points.csv), [every run](../bench/results/2026-12-03-throughput-96ab1969d8a3/run.log).

![Throughput and enqueue-to-start latency against offered load](../bench/results/2026-12-03-throughput-96ab1969d8a3/chart.svg)

| Offered steps/s | Achieved steps/s | Start p50 | Start p99 | Step ack p99 |    Backlog after load | Engine CPU | Postgres CPU |
| --------------: | ---------------: | --------: | --------: | -----------: | --------------------: | ---------: | -----------: |
|             100 |              100 |    140 ms |    261 ms |        25 ms |                 0.1 s |        21% |          10% |
|             250 |              247 |     70 ms |    212 ms |       101 ms |                 0.2 s |        27% |          12% |
|             500 |          **484** |    181 ms |    438 ms |       372 ms |                 0.4 s |        34% |          28% |
|           1,000 |              813 |  1,087 ms |  1,602 ms |       382 ms | 2.3 s: falling behind |        38% |          53% |

**Sustained: 484 steps/s** (48 ten-step runs per second). At 1,000 steps/s offered the engine fell behind: the backlog took 2.3 s to clear after the load stopped. CPU is percent of one core; Postgres could use 8.

## Latency

`make bench SCENARIO=latency` at 25/50/75% of 484 steps/s, commit `e12643f`: [summary](../bench/results/2026-12-03-latency-e12643f842a5/summary.md).

| Offered steps/s | Start p50 | Start p95 | Start p99 | Step ack p50 | Step ack p99 |
| --------------: | --------: | --------: | --------: | -----------: | -----------: |
|             120 |    148 ms |    249 ms |    267 ms |       8.7 ms |      31.8 ms |
|             240 |    141 ms |    247 ms |    255 ms |      12.1 ms |      36.6 ms |
|             360 |    142 ms |    241 ms |    253 ms |      16.7 ms |      37.9 ms |

Enqueue-to-start sits between 0 and 250 ms with a median near 140 ms at every load: an idle worker stream looks for work every `SPOOL_POLL_INTERVAL_MS` (250 ms), so a run triggered just after a poll waits for the next one. Once a run has started, each further step costs a step ack of about 9–12 ms at the median.

## What limits it, and how we know

Neither CPU is busy: at the first load the engine could not sustain, the engine used 38% of one core and Postgres 53% of one of its 8. Two diagnostic runs at that load (1,000 steps/s offered), changing one thing each:

| Change                                     | Achieved | Start p99 | Backlog after load | Verdict       | Output                                                           |
| ------------------------------------------ | -------: | --------: | -----------------: | ------------- | ---------------------------------------------------------------- |
| None (baseline)                            |      813 |  1,602 ms |              2.3 s | behind        | [baseline](../bench/results/2026-12-03-throughput-96ab1969d8a3/) |
| Engine pool 10 → 40 connections            |      899 |    318 ms |              1.1 s | just behind   | [pool-40](../bench/results/diagnostics/pool-40/)                 |
| Postgres `synchronous_commit=off`, pool 10 |      945 |    931 ms |              < 1 s | **sustained** | [sync-commit-off](../bench/results/diagnostics/sync-commit-off/) |

Turning off the wait for each commit's WAL flush made the load sustainable, and more connections helped less. **The baseline is bound by commit latency: every step is its own transaction with its own WAL flush, on Docker Desktop's virtual disk, through a 10-connection pool.** This is the PRD's stage 1 bottleneck ("commit rate (fsync per transaction)"), whose fix is M6: batched claims, group commit of step reports, batched heartbeats. `synchronous_commit=off` is a diagnostic, not a recommendation: it can lose the last commits on a crash, which Spool's guarantees do not allow.

The two diagnostic folders are labelled `-dirty` by a bug since fixed (`e12643f`): the check counted the untracked result files of the baseline run. The code that ran was commit `96ab196` unchanged.

## M6: one change at a time

Same machine, setup and knobs as the baseline; each row is one change, measured on its own commit. "Sustained" is the highest load the engine kept up with; latency is at 50% of that row's maximum.

| Change                                  | Commit                                              | Sustained steps/s | Start p50 / p99 at 50% | Step ack p50 / p99 at 50% | Next limit                                                                                                                          | Results                                                                                                                          |
| --------------------------------------- | --------------------------------------------------- | ----------------: | ---------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Baseline (M5)                           | `96ab196`                                           |               484 | 141 / 255 ms           | 12.1 / 36.6 ms            | one request at a time per worker stream                                                                                             | [throughput](../bench/results/2026-12-03-throughput-96ab1969d8a3/), [latency](../bench/results/2026-12-03-latency-e12643f842a5/) |
| Answer a stream's requests concurrently | `304dddd`                                           |  **1,946** (4.0×) | 45 / 102 ms            | 4.6 / 9.4 ms              | per-step statements and commits through a 10-connection pool (Postgres 113% of a core at the plateau, engine 53%)                   | [throughput](../bench/results/2026-12-03-throughput-304dddd62963/), [latency](../bench/results/2026-12-03-latency-304dddd62963/) |
| Group commit of step reports            | `f5c6a40`                                           |  **7,914** (4.1×) | 39 / 108 ms            | 6.1 / 11.9 ms             | the engine process (79% of its one JavaScript thread at 10,000 offered), on a laptop shared with the workers and the load generator | [throughput](../bench/results/2026-12-03-throughput-f5c6a4038afa/), [latency](../bench/results/2026-12-03-latency-f5c6a4038afa/) |
| LISTEN/NOTIFY wake-ups                  | `d370105` (measured with the harness fix `5db3755`) | **9,907** (1.25×) | **5.1 / 10.2 ms**      | 5.7 / 10.5 ms             | the engine process (83% of a core), on the shared laptop                                                                            | [throughput](../bench/results/2026-12-03-throughput-5db3755256f5/), [latency](../bench/results/2026-12-03-latency-5db3755256f5/) |

### Answering a stream's requests concurrently

The baseline's diagnosis named commit latency, because `synchronous_commit=off` made the failing load sustainable. Measuring the next change showed why that was only half the story: the engine answered each worker stream's requests one at a time, so four workers meant at most four step transactions in progress, and anything that shortened each transaction, such as not waiting for its flush, raised the ceiling. Answering requests as each finishes removed that cap: 1,946 steps/s sustained, with p99 enqueue-to-start inside the 100 ms target at that load (95 ms). At 3,000 offered the engine plateaued at the same rate with Postgres at 113% of one core and the engine at 53%: each step is still about five statements and a commit, through ten pooled connections. That is what group commit addresses next.

### Group commit of step reports

Step reports from every worker stream now share transactions: up to 100 per transaction, four transactions in progress, each about five set-based statements whatever the batch size, so the per-step cost moved from five round trips and a WAL flush to a share of them. Sustained throughput rose from 1,946 to 7,914 steps/s (16× the 0.1 baseline); at 10,000 offered the engine fell behind with its process at 79% of a core and Postgres at about one of its 8 cores. The next limit is the single engine process, on a laptop that also runs four worker processes (69% of a core together) and the load generator: several engines (M6 step 5) test it. Latency at light load is still set by the 250 ms poll (p99 244 ms at 25% load), which LISTEN/NOTIFY addresses next.

### LISTEN/NOTIFY wake-ups

Tasks that become claimable now notify their queue from a trigger, and each engine wakes one idle stream on that queue instead of letting it sleep until its next 250 ms poll. Enqueue-to-start fell from a p50 of 39 ms and p99 of 108 ms at 50% load to **5.1 ms and 10.2 ms**, and at light load (100 steps/s) from a p99 near 250 ms to 20 ms. Throughput rose too, from 7,914 to 9,907 steps/s, because streams no longer idle between runs; the commit-time lock that NOTIFY takes did not show as a cost at these rates. At 12,000 offered the engine process (83% of a core) is the limit again.

Measuring this found a harness bug: the latency scenario crashed at about 5,000 triggers a second, because Node 24's fetch threw an uncaught EINVAL setting a pooled socket's type of service on macOS. The load generator now uses node:http (`5db3755`); the engine is unchanged, and both scenarios were re-measured with the fixed harness.

## Scale-out

`make bench SCENARIO=scale-out` on commit `327a499`: the throughput ramp with 1, 2 and 4 engine processes on one database, the 4 worker processes spread across them and triggers sent to each in turn. Results: [1 engine](../bench/results/2026-12-03-scale-out-1-engines-327a49916dbf/), [2 engines](../bench/results/2026-12-03-scale-out-2-engines-327a49916dbf/), [4 engines](../bench/results/2026-12-03-scale-out-4-engines-327a49916dbf/).

| Engines |              Sustained steps/s | At 8,000 offered: engines' CPU | Postgres CPU | Postgres CPU per 1,000 steps |
| ------: | -----------------------------: | -----------------------------: | -----------: | ---------------------------: |
|       1 |                          9,888 |                            75% |         155% |                   0.20 cores |
|       2 |                 11,080 (1.12×) |                           125% |         196% |                   0.25 cores |
|       4 | none at 8,000 (6,606 achieved) |                           174% |         225% |                   0.34 cores |

On this laptop, more engines do not scale, for two measured reasons. First, there is one machine: engines, workers, the load generator and Postgres's Docker VM share 8 cores, and at 4 engines the measured processes alone use over 4.6 of them before the load generator and the VM. Second, group commit batches per engine: spread over more engines, each engine sees fewer of the step reports, its batches shrink, and Postgres does more transactions for the same steps, which shows as Postgres CPU per step rising by 27% at 2 engines and 74% at 4. The PRD's "≥ 3× from 1 to 4 engines until Postgres saturates" needs engines on machines separate from Postgres, which this setup does not have (D23); the batching effect is a real cost of spreading workers thinly, worth keeping a worker's engine choice coarse.

## Soak

`make bench SCENARIO=soak`: a steady 495 runs/s (4,950 steps/s, 50% of the 9,907 maximum) for 7.5 minutes, one engine and 4 workers, sampled every 30 s. The PRD's soak is 60 minutes at 70%; a 30-minute run at 70% was stopped by the laptop's low-memory reaper, so this one is shorter and lighter, and the 60-minute run is listed under Not verified in PROGRESS.

| Run                               | Commit    | Steps/s achieved | Drift, first quarter to last | `tasks` size    | `tasks` dead tuples   | `steps` size, 30 s to 7 min | Start p50 / p99 / max   | Results                                                |
| --------------------------------- | --------- | ---------------: | ---------------------------: | --------------- | --------------------- | --------------------------- | ----------------------- | ------------------------------------------------------ |
| Before the fixes                  | `5372ae7` |            4,949 |                        +0.9% | 7.8 to 20.7 MiB | 131k to 322k, cycling | 25 to 348 MiB               | 6.7 ms / 703 ms / 1.4 s | [soak](../bench/results/2026-12-03-soak-5372ae70e5b7/) |
| Notify after the commit (D98)     | `d5676e1` |            4,938 |                        +1.2% | 7.3 to 22.0 MiB | 129k to 319k, cycling | 25 to 343 MiB               | 8.6 ms / 1.3 s / 2.9 s  | [soak](../bench/results/2026-12-03-soak-d5676e129799/) |
| Heartbeats lock in id order (D99) | `f6a3b57` |            4,949 |                        +6.5% | 8.8 to 21.7 MiB | 134k to 353k, cycling | 24 to 342 MiB               | 9.7 ms / 4.3 s / 6.0 s  | [soak](../bench/results/2026-12-03-soak-f6a3b5742140/) |

**What holds.** Throughput did not decay in any run: the last quarter ran at or above the first. The hot `tasks` table stayed between 7 and 23 MiB because tasks are deleted when their run ends, and its dead tuples rose and fell as autovacuum (tuned in migration 0001: `fillfactor = 70`, scale factor 0.01) kept up; vacuums of `tasks` took at most 0.4 s (`log_autovacuum_min_duration=0` during a diagnostic run). The history grew 14× with no effect on throughput, which is the evidence for leaving it unpartitioned for now (D100).

**What the soak found in Spool, and fixed.** The first run's tail (p99 703 ms) led to two real defects, each found by sampling `pg_stat_activity` with `pg_blocking_pids` during a run after ruling out WAL checkpoints (`max_wal_size=4GB` made it worse: [run](../bench/results/diagnostics/soak-max-wal-4gb/)), index bloat (a claim over 240k dead rows took 9 ms, then 0.14 ms) and vacuum duration:

- D98: the LISTEN/NOTIFY triggers notified inside each trigger's transaction, and a notifying commit holds one database-wide lock until it is flushed, so commits queued single file behind the disk (74 of 87 blocked samples). The engine now notifies after the commit, in a statement that writes no data.
- D99: heartbeats renewed a worker's leases in join order while step-report batches lock in id order; the Postgres log showed four deadlocks in four minutes, each costing the one-second `deadlock_timeout`. Heartbeats now lock in id order (zero deadlocks in the next 7.5-minute run), and a conflict that still happens is retryable.

**What remains is the laptop, not Spool.** The later runs' tails grew while the fixes went in, so the old and new commits were run back to back, alternating, with the host's swap-outs counted ([A/B runs](../bench/results/diagnostics/soak-ab-swap/), 3 minutes each):

| Run                         | Host swap-outs (16 KiB pages) | Start p50 / p95 / p99 / max             | Step ack p99 |
| --------------------------- | ----------------------------: | --------------------------------------- | -----------: |
| `5372ae7`, before the fixes |                       391,132 | 17.6 ms / 2,279 ms / 2,918 ms / 3.8 s   |       120 ms |
| `f6a3b57`, after            |                       325,304 | 7.5 ms / 1,073 ms / 2,548 ms / 3.1 s    |        99 ms |
| `5372ae7`, before the fixes |                       128,188 | 6.5 ms / 16.5 ms / 156 ms / 641 ms      |        32 ms |
| `f6a3b57`, after            |                        77,788 | **5.6 ms / 10.5 ms / 18.6 ms** / 259 ms |        17 ms |

The fixed commit is better in both pairs, and within each commit the tail follows the host's swapping. Sampling `vm_stat` every second during another run showed it directly: seconds where a trigger waited over 300 ms averaged 8,094 swap-outs a second against 673 in the other seconds, and 71% of them were swapping out against 16%; the stall seconds without a swap-out were the ones next to a stall, while the backlog drained at up to 9,200 steps/s. This 8 GiB laptop had about 6 GiB in swap during these runs, with the engine, workers, load generator, Postgres's Docker VM and the desktop sharing it. With little swapping, the fixed engine's p99 enqueue-to-start at 50% load is 18.6 ms, inside the PRD's 50 ms; a long soak on a machine that does not swap is the measurement to trust.

## Fairness

`make bench SCENARIO=fairness BENCH_DURATION_MS=60000`, the PRD's scenario: one tenant queues a backlog as fast as the engine takes it, retrying shed triggers, while 50 small tenants each trigger one run a second for 60 s; then the harness waits for every small run to start. One engine, 10 no-op steps per run. Runs 1 and 3 drive older engines with this commit's harness, hence `-dirty`.

| Run | Engine                                                        | Workers, backlog |  Small runs shed | Small start p50 / p95 / p99 / max    | Noisy steps/s meanwhile | Results                                                                                                          |
| --- | ------------------------------------------------------------- | ---------------- | ---------------: | ------------------------------------ | ----------------------: | ---------------------------------------------------------------------------------------------------------------- |
| 1   | `ab2c29e`: claims take the queue's oldest tasks               | 4, 100,000       |       0 of 3,000 | 55.3 s / 65.8 s / 66.9 s / 67.1 s    |                   6,683 | [run 1](../bench/results/2026-12-03-fairness-m7/1-fifo-defaults-2026-12-03-fairness-ab2c29ed0e29-dirty/)         |
| 2   | `5a38c75`: turns across tenants (D101), fair admission (D102) | 4, 100,000       |       0 of 3,000 | **68 ms / 172 ms / 494 ms / 825 ms** |                   5,814 | [run 2](../bench/results/2026-12-03-fairness-m7/2-fair-defaults-2026-12-03-fairness-5a38c7593071/)               |
| 3   | `af88c5f`: turns, but a full queue sheds everyone             | 1, 150,000       | **962 of 3,000** | 66 ms / 113 ms / 360 ms / 550 ms     |                   3,300 | [run 3](../bench/results/2026-12-03-fairness-m7/3-global-admission-full-2026-12-03-fairness-af88c5f6272e-dirty/) |
| 4   | `5a38c75`                                                     | 1, 150,000       |       0 of 3,000 | 55 ms / 98 ms / 266 ms / 632 ms      |                   3,054 | [run 4](../bench/results/2026-12-03-fairness-m7/4-fair-admission-full-2026-12-03-fairness-5a38c7593071/)         |

**Claims (D101).** With claims in queue order, every small run waited behind the backlog: a median of 55 s, all of it queueing. Taking turns across tenants brings that to 68 ms, 800× less, and every small run started. The noisy tenant pays little for it: 5,814 steps/s instead of 6,683 while the small tenants' 50 runs a second, about 7% of the work, take their turns.

**Admission (D102).** Runs 3 and 4 use one worker, so the backlog holds the default 100,000-task limit full for the whole minute (the noisy tenant's triggers were shed and retried about 35,000 times in both). With fair claims but the old admission rule, a third of the small tenants' runs were refused with 429 and never reached the queue. Shedding only the tenants that hold an equal share of the full queue admitted all of them, and they started as quickly as with a queue below its limit.

**What limits the small tenants' tail.** In run 2 the engine is also accepting the noisy tenant's triggers at about 2,000 a second; an earlier run of the scenario with the backlog queued first, before the small tenants started, gave p50 16 ms and p99 195 ms on the same engine ([result](../bench/results/2026-12-03-fairness-af88c5f6272e/)). The remaining tail is the engine process shared by both loads on this laptop; a small run still waits at most for one turn of the claims in progress.

## Agent-realistic

`make bench SCENARIO=agent-realistic BENCH_DURATION_MS=60000 BENCH_WARMUP_MS=30000`, the PRD's slow-I/O scenario (D105): every step works for a uniform 200 ms to 5 s, like a model call, 10 steps a run (a 26 s mean), triggered at 384.6 runs/s for 60 s so that about 10,000 runs are running at once. 12 workers of 1,000 slots, one engine. Latency counts only runs triggered after the first 30 s, once the target is reached. Two runs at `033ac79`, one after the other on the same laptop:

| Run | Peak running | Start p50 / p95 / p99 / max         | Between steps p50 / p99 | Triggers not accepted        | Engine / workers / Postgres CPU | Results                                                                                         |
| --- | -----------: | ----------------------------------- | ----------------------- | ---------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   |       11,867 | 3.9 s / 6.7 s / 7.7 s / 8.3 s       | 52 ms / 5.8 s           | 339 (302 failed, 37 dropped) | 50% / 73% / 115%                | [run 1](../bench/results/2026-12-04-agent-realistic/1-2026-12-04-agent-realistic-033ac79b8031/) |
| 2   |   **10,136** | **12 ms / 43 ms / 100 ms / 421 ms** | **17 ms / 46 ms**       | 0                            | 50% / 70% / 212%                | [run 2](../bench/results/2026-12-04-agent-realistic/2-2026-12-04-agent-realistic-033ac79b8031/) |

Every accepted run finished in both.

**Run 2** is the engine carrying the load: 10,136 runs at once against a target of 10,000, a run's first step starting 12 ms after its trigger at the median, and Spool adding 17 ms between one 200 ms–5 s step and the next. No CPU was saturated; the steps' own work sets the pace, so steps/s (2,159 to 2,290 over the whole span, which includes the 26 s climb and the drain) say nothing about capacity here.

**Run 1** shows what happens with too few spare slots. The laptop was swapping (4.5 GiB of swap in use after the run, on 8 GiB of memory with 12 worker processes, the engine and Postgres), the likely reason that the triggers' HTTP requests failed or backed up (the failures' errors were not recorded) (302 failed, 37 dropped by the generator), and runs slowed. A slower run holds its slot longer, so more runs were running at once, up to 11,867 of 12,000 slots; a step that finds no free slot waits in the queue, which lengthens its run further. The p99 of 5.8 s between steps is that queueing. Nothing was lost: the queued steps ran once a slot freed. The scenario's fifth of spare slots (D105) is enough on a quiet machine and not on one that swaps.

## Events

`make bench SCENARIO=events BENCH_DURATION_MS=15000` (D106): 32 closed-loop senders call SendEvent for 15 s with no runs waiting, first all on one event name, then each on its own name, each naming on a fresh database and engine. Sending and waiting for one name in one tenant take that name's lock (D84). Three runs at `73e89f7`:

| Run | One name: events/s, p50 / p99 | A name per sender: events/s, p50 / p99 | One name's share | Results                                                                       |
| --- | ----------------------------- | -------------------------------------- | ---------------: | ----------------------------------------------------------------------------- |
| 1   | 919, 34.3 ms / 47.8 ms        | 2,948, 10.5 ms / 17.8 ms               |              31% | [run 1](../bench/results/2026-12-04-events/1/2026-12-04-events-73e89f7977dc/) |
| 2   | 898, 35.0 ms / 51.3 ms        | 2,886, 10.7 ms / 18.6 ms               |              31% | [run 2](../bench/results/2026-12-04-events/2/2026-12-04-events-73e89f7977dc/) |
| 3   | 950, 32.8 ms / 49.8 ms        | 2,963, 10.5 ms / 17.4 ms               |              32% | [run 3](../bench/results/2026-12-04-events/3/2026-12-04-events-73e89f7977dc/) |

Every answered send was stored, and none failed. **One hot name takes about 920 events a second, a third of what the same senders get across many names**, and a send's p50 round trip goes from 10.5 to 34 ms because it waits for the sends ahead of it. That is the lock doing its job: sends of one name run one transaction at a time (lock, insert, look for waits, commit), so their rate is bounded by one such transaction's length, about 1.1 ms here. Per tenant and name, not globally: a webhook source that sends many names, or many tenants, is not limited by it. Not measured: sends that resolve many waits each, which hold the lock longer.

## Against the PRD targets

| PRD target                                                | Baseline                                                                                                                                                       | Status                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| ≥ 2,000 steps/s on one Postgres node                      | 9,907 steps/s after M6 step 3 (484 at 0.1; laptop, Docker)                                                                                                     | **Met**                                                          |
| Enqueue-to-start p50 < 10 ms, p99 < 50 ms at 50% load     | p50 5.1 ms, p99 10.2 ms at 4,950 steps/s after M6 step 3 (141 / 255 ms at 0.1)                                                                                 | **Met**                                                          |
| Recovery after worker `kill -9` < lease + 1 s             | under 5 s with a 1 s lease in the kill demo, asserted in CI                                                                                                    | Not benchmarked here                                             |
| 0 lost steps and 0 duplicate effects across 1,000 kills   | 6–7 kills per CI run with 0 violations; `make chaos-long` (1,000 kills) not yet run                                                                            | Not yet measured at 1,000                                        |
| ≥ 3× from 1 to 4 engine replicas                          | 1.12× at 2 engines, lower at 4, on one laptop (see Scale-out)                                                                                                  | Not measurable on one machine; needs engines apart from Postgres |
| Throughput flat over a 1-hour soak (no decay from bloat)  | 7.5 minutes at 50% load: no decay in three runs, `tasks` under 23 MiB while `steps` grew 14× (see Soak)                                                        | Met for 7.5 minutes; 60 minutes at 70% not run on this laptop    |
| One tenant's 100k-run burst cannot starve others (F12)    | Small tenants' runs started at p50 68 ms and p99 494 ms behind a 100k backlog (55 s and 67 s before); none shed with the queue held full (962 of 3,000 before) | Met on the laptop (see Fairness)                                 |
| 10k concurrent runs of 200 ms–5 s steps (agent-realistic) | 10,136 running at once, start p50 12 ms and p99 100 ms, 17 ms between steps; a run on a swapping laptop queued for slots (start p50 3.9 s), with no run lost   | Met once of two runs on the laptop (see Agent-realistic)         |

## Variance

Repeats of one point differ widely on this laptop: at 1,000 steps/s offered the three baseline runs gave p99 starts of 523 ms, 1,602 ms and 3,061 ms. The median run is reported; every run of the baseline is in its [run log](../bench/results/2026-12-03-throughput-96ab1969d8a3/run.log), and since M5 step 2 the harness writes that log into every result directory itself (the latency run above predates that and keeps medians only). Numbers from a quiet server would be steadier; these are a baseline to improve on, not a claim about production hardware.
