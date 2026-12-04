# bench

The load harness (PRD "Benchmarks and chaos tests"). One command per scenario:

```sh
make up                                   # Postgres; or point DATABASE_URL at another server
make bench SCENARIO=throughput            # ramp the load until the engine falls behind
make bench SCENARIO=latency BENCH_MAX_STEPS_PER_SEC=<from throughput>   # 25/50/75% of max
make bench SCENARIO=scale-out            # the throughput ramp with 1, 2 and 4 engines
make bench SCENARIO=soak BENCH_SOAK_RUNS_PER_SEC=<70% of max> BENCH_DURATION_MS=900000   # steady load, sampled
make bench SCENARIO=fairness BENCH_DURATION_MS=60000   # 50 small tenants behind a 100k-run backlog
make bench SCENARIO=agent-realistic BENCH_DURATION_MS=60000 BENCH_WARMUP_MS=30000   # 10k runs of slow steps at once
make bench SCENARIO=events BENCH_DURATION_MS=15000   # SendEvent on one hot name against a name per sender
```

The `events` scenario measures the cost of the per-name event lock (D84): `BENCH_EVENT_SENDERS` closed-loop senders (32) call SendEvent with no runs waiting for `BENCH_DURATION_MS`, first all on one name, then each on its own, on a fresh database and engine each. It reports events/s and round-trip percentiles for both, and checks that every answered send was stored (`summary.md`, `result.json`).

The `agent-realistic` scenario (PRD): every step works for a uniform 200 ms to 5 s (`BENCH_AGENT_STEP_MIN_MS`, `BENCH_AGENT_STEP_MAX_MS`), like a model call, and the trigger rate is sized by Little's law to keep `BENCH_AGENT_RUNNING` runs (10,000) running at once: the target divided by the mean run's work, 384.6 runs/s for 10 steps. The workers get a fifth more slots than the target, 1,000 each (the SDK's most), so 12 of them by default; `BENCH_WORKERS` and `BENCH_CONCURRENCY` are ignored. It runs one point, once. Steps/s follow the offered load here, not Spool's capacity; what it shows is whether the engine carries that many runs: the peak running at once (`peak_running_runs`, from the database), enqueue-to-start, and the gap Spool adds between slow steps. Warm-up should cover the climb to the target, about one mean run.

The `fairness` scenario (PRD): one tenant, `noisy`, queues `BENCH_FAIRNESS_BACKLOG` runs as fast as the engine takes them (retrying shed triggers), while `BENCH_FAIRNESS_TENANTS` small tenants each trigger `BENCH_FAIRNESS_RATE` runs a second for `BENCH_DURATION_MS`, and the harness waits up to `BENCH_DRAIN_TIMEOUT_MS` for every small run to start. It reports the small tenants' enqueue-to-start percentiles, their shed and never-started runs, and the noisy tenant's steps per second meanwhile (`summary.md`, `result.json`).

Each scenario writes `bench/results/<date>-<scenario>-<commit>/`: `points.csv` (every measured point), `meta.json` (hardware, versions, Postgres settings, every knob), `chart.svg` and `summary.md` (the chart, its data as a table, and what limits each point). A result from a working tree with uncommitted changes is marked `-dirty`.

## Method

Every point is independent: a fresh database on the server (created and dropped by the harness, so development data is never touched), the built engine as its own process, and `BENCH_WORKERS` real SDK worker processes running a workflow of `BENCH_STEPS` no-op steps, so what is measured is Spool's overhead, not the work. Each point runs `BENCH_REPEATS` times (3, per the PRD) and the median run by throughput is kept.

- **Load** is open-loop: runs are triggered over plain HTTP/1.1 JSON on a fixed schedule, whatever the engine answers, so a slow engine shows as latency and backlog instead of quietly lowering the offered load.
- **Latency** comes from the database clock only, so no harness or worker clock skews it. Enqueue-to-start is the trigger's commit to the first step's start (the step's report commit minus its own duration, so it includes the report's round trip). Step ack is one step's recorded finish to the next step's start. Runs triggered during the first `BENCH_WARMUP_MS` are left out.
- **Throughput** is every recorded step divided by the time from the first trigger to the last step's finish: it includes the tail, so it slightly understates a sustained rate and never overstates it.
- **Keeping up** (`throughput`): a point is sustained when every trigger was accepted, every run finished, and the backlog cleared within max(1 s, 10% of the load's duration) after the last trigger. The ramp stops at the first point that is not. The p99 latency target (`BENCH_P99_LIMIT_MS`, the PRD's 100 ms) is judged separately: the result names both the highest sustained load and the highest that met the target.
- **CPU** is the cumulative CPU time of the engine and worker processes over the load window (`ps`), as percent of one core, and Postgres's container CPU from `docker stats` when it runs in Docker. The summary names the likely limit: the engine's single JavaScript thread near 100%, Postgres near its Docker CPUs, or neither, when the limit is round trips and commit latency.

Ctrl+C or SIGTERM stops the benchmark and every engine and worker it started. An interrupted run leaves its `bench_<id>` database on the server (dropping it needs the run to finish); remove it with `DROP DATABASE bench_<id>`.

## Knobs

| Variable                              | Default                                                    | Meaning                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                        | `make up`'s server                                         | A server where the harness may create and drop databases                                                     |
| `BENCH_RATES`                         | `10,25,50,100,150,200,300,400,600,800,1000,1200,1500,2000` | Runs triggered per second at each `throughput` point                                                         |
| `BENCH_MAX_STEPS_PER_SEC`             | none                                                       | The `latency` scenario's 100%                                                                                |
| `BENCH_DURATION_MS`                   | `10000`                                                    | Load per point                                                                                               |
| `BENCH_WARMUP_MS`                     | `2000`                                                     | Runs triggered this early are left out of latency                                                            |
| `BENCH_STEPS`                         | `10`                                                       | Steps per run                                                                                                |
| `BENCH_STEP_MS`                       | `0`                                                        | Simulated work per step                                                                                      |
| `BENCH_ENGINES`                       | `1`                                                        | Engine processes sharing the database (`throughput`, `latency`); workers and triggers are spread across them |
| `BENCH_ENGINE_COUNTS`                 | `1,2,4`                                                    | The engine counts the `scale-out` scenario ramps, one result directory each                                  |
| `BENCH_WORKERS`, `BENCH_CONCURRENCY`  | `4`, `64`                                                  | Worker processes and slots each                                                                              |
| `BENCH_REPEATS`                       | `3`                                                        | Runs per point; the median is kept                                                                           |
| `BENCH_POOL_SIZE`                     | `10`                                                       | The engine's Postgres pool (`SPOOL_DB_POOL_SIZE`)                                                            |
| `BENCH_P99_LIMIT_MS`                  | `100`                                                      | The latency target                                                                                           |
| `BENCH_DRAIN_TIMEOUT_MS`              | `30000`                                                    | How long the backlog may take before a point fails                                                           |
| `BENCH_PG_CONTAINER`                  | `spool-postgres-1`                                         | Docker container to sample Postgres CPU from                                                                 |
| `BENCH_SOAK_RUNS_PER_SEC`             | none                                                       | The `soak` scenario's steady rate                                                                            |
| `BENCH_SAMPLE_EVERY_MS`               | `30000`                                                    | How often the `soak` samples throughput and table sizes (`samples.csv`)                                      |
| `BENCH_FAIRNESS_BACKLOG`              | `100000`                                                   | Runs the noisy tenant queues in the `fairness` scenario                                                      |
| `BENCH_FAIRNESS_TENANTS`              | `50`                                                       | Small tenants in the `fairness` scenario                                                                     |
| `BENCH_FAIRNESS_RATE`                 | `1`                                                        | Runs per second each small tenant triggers                                                                   |
| `BENCH_EVENT_SENDERS`                 | `32`                                                       | Closed-loop SendEvent senders in the `events` scenario                                                       |
| `BENCH_AGENT_RUNNING`                 | `10000`                                                    | Runs the `agent-realistic` scenario keeps running at once                                                    |
| `BENCH_AGENT_STEP_MIN_MS`, `…_MAX_MS` | `200`, `5000`                                              | The range each `agent-realistic` step works for                                                              |
| `BENCH_KEEP_DATABASE`                 | unset                                                      | `1` leaves each point's database in place afterwards, to study its runs; drop it by hand                     |
| `BENCH_RESULTS_DIR`                   | `results`                                                  | Output directory, relative to `bench/`                                                                       |
| `BENCH_NOTES`                         | empty                                                      | Free text recorded with the result, such as what else the machine was doing                                  |
