import { fileURLToPath } from "node:url";
import { engineErrors, startEngine, type RunningEngine } from "@spool/chaos/harness/engine";
import { JsonProcess, waitUntil } from "@spool/chaos/harness/processes";
import { cpuPercent, cpuSeconds, sampleContainerCpu } from "./cpu.js";
import { createBenchDatabase } from "./database.js";
import { generateLoad, type LoadResult } from "./load.js";
import { measure, type Measurements } from "./measure.js";
import { startSampler, type Sample } from "./sampler.js";
import { BENCH_WORKFLOW } from "./workload.js";

// The same from src/ (tests) and dist/ (make bench): both sit one level below the package.
const WORKER_ENTRY = fileURLToPath(new URL("../dist/worker.js", import.meta.url));

export interface PointConfig {
  /** A Postgres server where the harness may create and drop databases. */
  readonly adminUrl: string;
  /** Runs triggered per second. */
  readonly ratePerSec: number;
  readonly durationMs: number;
  /** Latency excludes runs triggered this early; the system is still warming up. */
  readonly warmupMs: number;
  readonly stepsPerRun: number;
  /** Simulated work per step; 0 measures Spool's own overhead. */
  readonly stepMs: number;
  /** With it, each step's work is uniform in [stepMs, stepMaxMs] (agent-realistic). */
  readonly stepMaxMs?: number;
  readonly workers: number;
  /** Engine processes sharing the database; workers and triggers are spread across them. */
  readonly engines: number;
  /** Slots per worker process. */
  readonly concurrency: number;
  /** How long the backlog may take to finish after the load stops before the point fails. */
  readonly drainTimeoutMs: number;
  /** Extra engine settings, such as SPOOL_DB_POOL_SIZE. */
  readonly engineEnv: Readonly<Record<string, string>>;
  /**
   * Leave the point's database in place afterwards, to study it (every run's timings are in
   * it); its name is logged. Off by default: points are independent and clean up.
   */
  readonly keepDatabase?: boolean;
  /** How often to sample the database during the load (the soak); null for no samples. */
  readonly sampleEveryMs: number | null;
  /** The Docker container running Postgres, to sample its CPU; null if not in Docker. */
  readonly pgContainer: string | null;
}

export interface PointResult extends Measurements {
  readonly ratePerSec: number;
  readonly offeredStepsPerSec: number;
  readonly load: LoadResult;
  /** Runs still unfinished when the drain timed out: the engine fell behind for good. */
  readonly unfinished: number;
  /** Percent of one core over the load window. */
  readonly cpu: {
    /** All engine processes together. */
    readonly engine: number;
    readonly workers: number;
    readonly postgres: number | null;
  };
  readonly engineErrors: number;
  /** The database over time, when sampling was asked for. */
  readonly samples: readonly Sample[];
}

function isReady(line: unknown): line is { event: "ready" } {
  return typeof line === "object" && line !== null && "event" in line && line.event === "ready";
}

/**
 * Measures one load level: a fresh database, the built engine and real SDK worker
 * processes, a fixed trigger rate for `durationMs`, then a drain until every run finished.
 * Everything is torn down afterwards, so points are independent.
 */
export interface Cluster {
  readonly engines: readonly RunningEngine[];
  readonly workers: readonly JsonProcess[];
}

/**
 * Starts the engines on `databaseUrl` and the worker processes, spread across the engines,
 * and waits until every worker is connected. Every process started is added to `processes`
 * as it starts, so the caller can stop them all even if a later one fails to start.
 */
export async function startCluster(
  databaseUrl: string,
  config: Pick<PointConfig, "engines" | "workers" | "concurrency" | "engineEnv">,
  processes: JsonProcess[],
): Promise<Cluster> {
  const engines: RunningEngine[] = [];
  // One at a time: each applies migrations on start, under their advisory lock.
  for (let n = 0; n < config.engines; n++) {
    const engine = await startEngine(databaseUrl, { ...config.engineEnv });
    processes.push(engine.process);
    engines.push(engine);
  }
  const engineFor = (n: number) => {
    const engine = engines[n % engines.length];
    if (engine === undefined) throw new RangeError("at least one engine is needed");
    return engine;
  };
  const workers = Array.from(
    { length: config.workers },
    (_, n) =>
      new JsonProcess(WORKER_ENTRY, {
        SPOOL_URL: engineFor(n).url,
        SPOOL_API_KEY: engineFor(n).apiKey,
        BENCH_CONCURRENCY: String(config.concurrency),
      }),
  );
  processes.push(...workers);
  await Promise.all(workers.map((w) => w.waitForLine(isReady, "the worker to connect")));
  return { engines, workers };
}

export async function runPoint(config: PointConfig): Promise<PointResult> {
  const db = await createBenchDatabase(config.adminUrl);
  const processes: JsonProcess[] = [];
  try {
    const { engines, workers } = await startCluster(db.url, config, processes);

    const enginePids = engines.map((engine) => pidOf(engine.process));
    const workerPids = workers.map(pidOf);
    const pids = [...enginePids, ...workerPids];
    const pgCpu = config.pgContainer === null ? null : sampleContainerCpu(config.pgContainer);
    const cpuBefore = await cpuSeconds(pids);
    const sampler =
      config.sampleEveryMs === null ? null : startSampler(db.sql, config.sampleEveryMs);
    const started = performance.now();
    const load = await generateLoad({
      targets: engines.map((engine) => ({ url: engine.url, apiKey: engine.apiKey })),
      workflow: BENCH_WORKFLOW,
      input: {
        steps: config.stepsPerRun,
        stepMs: config.stepMs,
        ...(config.stepMaxMs === undefined ? {} : { stepMaxMs: config.stepMaxMs }),
      },
      ratePerSec: config.ratePerSec,
      durationMs: config.durationMs,
      // Enough for any rate this harness can drive; a larger backlog means it fell behind.
      maxInFlight: 512,
    });
    const wallSeconds = (performance.now() - started) / 1000;
    const samples = sampler === null ? [] : await sampler.stop();
    const cpuAfter = await cpuSeconds(pids);
    const postgres = pgCpu === null ? null : await pgCpu.stop();

    let unfinished = Number.NaN;
    try {
      await waitUntil(
        async () => {
          const [row] = await db.sql<{ left: number }[]>`
            SELECT count(*)::int AS left FROM runs WHERE status <> 'succeeded'`;
          unfinished = row?.left ?? Number.NaN;
          return unfinished === 0;
        },
        "every run to finish",
        config.drainTimeoutMs,
      );
    } catch {
      // Reported in the result: the point is over capacity, which the scenario detects.
    }

    const measured = await measure(db.sql, { warmupMs: config.warmupMs });
    for (const process of processes) process.signal("SIGTERM");
    await Promise.all(processes.map((p) => p.exited));
    return {
      ...measured,
      ratePerSec: config.ratePerSec,
      offeredStepsPerSec: config.ratePerSec * config.stepsPerRun,
      load,
      unfinished,
      cpu: {
        engine: cpuPercent(cpuBefore, cpuAfter, enginePids, wallSeconds),
        workers: cpuPercent(cpuBefore, cpuAfter, workerPids, wallSeconds),
        postgres,
      },
      engineErrors: engines.reduce((sum, engine) => sum + engineErrors(engine).length, 0),
      samples,
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    if (config.keepDatabase === true) {
      await db.sql.end();
      console.log(`kept the point's database: ${db.url}`);
    } else {
      await db.drop();
    }
  }
}

export function pidOf(process: JsonProcess): number {
  const { pid } = process;
  if (pid === undefined) throw new Error("a benchmark process did not start");
  return pid;
}
