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

## Against the PRD targets

| PRD target                                              | Baseline                                                                            | Status                                                                 |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| ≥ 2,000 steps/s on one Postgres node                    | 484 steps/s (laptop, Docker)                                                        | Not met. Bound by per-step commits (above); M6                         |
| Enqueue-to-start p50 < 10 ms, p99 < 50 ms at 50% load   | p50 141 ms, p99 255 ms at 240 steps/s                                               | Not met. Bound by the 250 ms poll; LISTEN/NOTIFY wake-ups are M6 (D58) |
| Recovery after worker `kill -9` < lease + 1 s           | under 5 s with a 1 s lease in the kill demo, asserted in CI                         | Not benchmarked here                                                   |
| 0 lost steps and 0 duplicate effects across 1,000 kills | 6–7 kills per CI run with 0 violations; `make chaos-long` (1,000 kills) not yet run | Not yet measured at 1,000                                              |
| ≥ 3× from 1 to 4 engine replicas                        | not measured                                                                        | M6 (scale-out scenario)                                                |

## Variance

Repeats of one point differ widely on this laptop: at 1,000 steps/s offered the three baseline runs gave p99 starts of 523 ms, 1,602 ms and 3,061 ms. The median run is reported; every run of the baseline is in its [run log](../bench/results/2026-12-03-throughput-96ab1969d8a3/run.log), and since M5 step 2 the harness writes that log into every result directory itself (the latency run above predates that and keeps medians only). Numbers from a quiet server would be steadier; these are a baseline to improve on, not a claim about production hardware.
