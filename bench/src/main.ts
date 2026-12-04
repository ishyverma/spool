import { killChildrenOnSignals } from "@spool/chaos/harness/processes";
import postgres from "postgres";
import { agentHeadline, agentLimits, sizeAgentLoad } from "./agent.js";
import { serverSettings } from "./database.js";
import { eventsHeadline, runEvents, writeEventsResults, type EventsResult } from "./events.js";
import { fairnessHeadline, runFairness, writeFairnessResults } from "./fairness.js";
import { runPoint, type PointResult } from "./point.js";
import { collectMeta, writeResults, writeSamples } from "./report.js";
import { throughputDrift } from "./sampler.js";
import {
  latency,
  overloadReason,
  throughput,
  type ScenarioOptions,
  type ThroughputResult,
} from "./scenarios.js";

/**
 * `make bench SCENARIO=<scenario>`, one of the names in the usage line below. Runs against
 * DATABASE_URL's server, creating and dropping one database per point; knobs are BENCH_*
 * variables (see bench/README.md).
 */
function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`${name} must be a non-negative number`);
  return value;
}

function list(name: string, fallback: readonly number[]): number[] {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return [...fallback];
  const values = raw.split(",").map(Number);
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new Error(`${name} must be a comma-separated list of positive numbers`);
  }
  return values;
}

// Ctrl+C or SIGTERM stops every engine and worker the benchmark started.
killChildrenOnSignals();

const scenario = process.argv[2];
const adminUrl = process.env.DATABASE_URL;
if (
  adminUrl === undefined ||
  adminUrl === "" ||
  (scenario !== "throughput" &&
    scenario !== "latency" &&
    scenario !== "scale-out" &&
    scenario !== "soak" &&
    scenario !== "fairness" &&
    scenario !== "agent-realistic" &&
    scenario !== "events")
) {
  console.error(
    "usage: DATABASE_URL=… main.js throughput|latency|scale-out|soak|fairness|agent-realistic|events",
  );
  process.exit(2);
}

const p99LimitMs = number("BENCH_P99_LIMIT_MS", 100);
const pgContainer = process.env.BENCH_PG_CONTAINER ?? null;
const settings = {
  durationMs: number("BENCH_DURATION_MS", 10_000),
  warmupMs: number("BENCH_WARMUP_MS", 2000),
  stepsPerRun: number("BENCH_STEPS", 10),
  stepMs: number("BENCH_STEP_MS", 0),
  workers: number("BENCH_WORKERS", 4),
  engines: number("BENCH_ENGINES", 1),
  concurrency: number("BENCH_CONCURRENCY", 64),
  repeats: number("BENCH_REPEATS", 3),
  dbPoolSize: number("BENCH_POOL_SIZE", 10),
  drainTimeoutMs: number("BENCH_DRAIN_TIMEOUT_MS", 30_000),
};
const logLines: string[] = [];
const log = (line: string) => {
  const stamped = `${new Date().toISOString().slice(11, 19)}  ${line}`;
  logLines.push(stamped);
  console.log(stamped);
};
const options: ScenarioOptions = {
  repeats: settings.repeats,
  log,
  point: {
    adminUrl,
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    stepsPerRun: settings.stepsPerRun,
    stepMs: settings.stepMs,
    workers: settings.workers,
    engines: settings.engines,
    concurrency: settings.concurrency,
    drainTimeoutMs: settings.drainTimeoutMs,
    keepDatabase: process.env.BENCH_KEEP_DATABASE === "1",
    engineEnv: { SPOOL_DB_POOL_SIZE: String(settings.dbPoolSize) },
    sampleEveryMs: null,
    pgContainer,
  },
};

const rates = list(
  "BENCH_RATES",
  [10, 25, 50, 100, 150, 200, 300, 400, 600, 800, 1000, 1200, 1500, 2000],
);

/** One line naming the best sustained load, the best within the latency limit, and why the ramp stopped. */
function headlineOf(result: ThroughputResult): string {
  const sustained = result.maxSustained;
  const fast = result.maxWithinLatency;
  const best =
    sustained === null
      ? "no rate was sustained"
      : `${sustained.stepsPerSec.toFixed(0)} steps/s sustained (p99 enqueue-to-start ${sustained.dispatchLagMs.p99.toFixed(1)} ms); ` +
        (fast === null
          ? `no load met p99 under ${String(p99LimitMs)} ms`
          : `${fast.stepsPerSec.toFixed(0)} steps/s with p99 under ${String(p99LimitMs)} ms`);
  return (
    best +
    (result.stoppedBecause === null
      ? "; the highest rate tried was still sustained"
      : `; next rate over capacity: ${result.stoppedBecause}`)
  );
}

const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
const pgSettings = await serverSettings(admin);
await admin.end();

/** Writes one result directory, with the log lines since the previous one. */
async function save(
  name: string,
  points: readonly PointResult[],
  headline: string,
  overrides: Readonly<Record<string, number>> = {},
  limits?: readonly string[],
): Promise<string> {
  const meta = await collectMeta(
    name,
    pgSettings,
    { ...settings, p99LimitMs, ...overrides },
    pgContainer,
  );
  log(headline);
  const { directory } = await writeResults(
    process.env.BENCH_RESULTS_DIR ?? "results",
    meta,
    points,
    p99LimitMs,
    headline,
    logLines,
    limits,
  );
  log(`results in ${directory}`);
  logLines.length = 0;
  return directory;
}

if (scenario === "throughput") {
  const result = await throughput(rates, p99LimitMs, options);
  await save("throughput", result.points, headlineOf(result));
} else if (scenario === "latency") {
  const max = number("BENCH_MAX_STEPS_PER_SEC", 0);
  if (max === 0)
    throw new Error("the latency scenario needs BENCH_MAX_STEPS_PER_SEC from a throughput run");
  const points = await latency(max, [0.25, 0.5, 0.75], options);
  await save("latency", points, `latency at 25/50/75% of ${String(max)} steps/s`);
} else if (scenario === "fairness") {
  // PRD fairness: one tenant queues a backlog, then many small tenants trigger while it drains.
  const fairness = {
    backlogRuns: number("BENCH_FAIRNESS_BACKLOG", 100_000),
    smallTenants: number("BENCH_FAIRNESS_TENANTS", 50),
    smallRunsPerSec: number("BENCH_FAIRNESS_RATE", 1),
  };
  const result = await runFairness({
    ...options.point,
    ...fairness,
    startTimeoutMs: settings.drainTimeoutMs,
  });
  const headline = fairnessHeadline(result);
  log(headline);
  const meta = await collectMeta("fairness", pgSettings, { ...settings, ...fairness }, pgContainer);
  const directory = await writeFairnessResults(
    process.env.BENCH_RESULTS_DIR ?? "results",
    meta,
    result,
    logLines,
  );
  log(`results in ${directory}`);
} else if (scenario === "events") {
  // D84: sending events of one name is serialised by its lock; measure that against a name per sender.
  const senders = number("BENCH_EVENT_SENDERS", 32);
  const results: EventsResult[] = [];
  for (const naming of ["one-name", "name-per-sender"] as const) {
    const result = await runEvents({
      adminUrl,
      engineEnv: options.point.engineEnv,
      senders,
      durationMs: settings.durationMs,
      naming,
      keepDatabase: options.point.keepDatabase === true,
    });
    log(
      `${naming}: ${result.eventsPerSec.toFixed(0)} events/s, p50 ${result.latencyMs.p50.toFixed(1)} ms, ` +
        `p99 ${result.latencyMs.p99.toFixed(1)} ms, ${String(result.failed)} failed`,
    );
    results.push(result);
  }
  const headline = eventsHeadline(results);
  log(headline);
  const meta = await collectMeta("events", pgSettings, { ...settings, senders }, pgContainer);
  const directory = await writeEventsResults(
    process.env.BENCH_RESULTS_DIR ?? "results",
    meta,
    results,
    logLines,
  );
  log(`results in ${directory}`);
} else if (scenario === "agent-realistic") {
  // PRD agent-realistic: slow steps like LLM calls, with about 10k runs running at once.
  const workload = {
    targetRunning: number("BENCH_AGENT_RUNNING", 10_000),
    stepsPerRun: settings.stepsPerRun,
    stepMinMs: number("BENCH_AGENT_STEP_MIN_MS", 200),
    stepMaxMs: number("BENCH_AGENT_STEP_MAX_MS", 5000),
  };
  const sizing = sizeAgentLoad(workload);
  log(
    `${sizing.ratePerSec.toFixed(1)} runs/s for a ${(sizing.meanRunMs / 1000).toFixed(1)} s mean run; ` +
      `${String(sizing.workers)} workers × ${String(sizing.slotsPerWorker)} slots`,
  );
  // The last runs need time to finish their slow steps: allow three of the longest runs.
  const drainTimeoutMs = Math.max(
    settings.drainTimeoutMs,
    3 * workload.stepsPerRun * workload.stepMaxMs,
  );
  const point = await runPoint({
    ...options.point,
    ratePerSec: sizing.ratePerSec,
    stepMs: workload.stepMinMs,
    stepMaxMs: workload.stepMaxMs,
    workers: sizing.workers,
    concurrency: sizing.slotsPerWorker,
    drainTimeoutMs,
  });
  await save(
    "agent-realistic",
    [point],
    agentHeadline(point, workload),
    {
      ...workload,
      stepMs: workload.stepMinMs,
      stepMaxMs: workload.stepMaxMs,
      ratePerSec: sizing.ratePerSec,
      workers: sizing.workers,
      concurrency: sizing.slotsPerWorker,
      drainTimeoutMs,
      repeats: 1,
    },
    [agentLimits(point, sizing.meanRunMs)],
  );
} else if (scenario === "soak") {
  // PRD soak: one long point at a steady load, sampled over time, to see whether anything decays.
  const rate = number("BENCH_SOAK_RUNS_PER_SEC", 0);
  if (rate === 0) throw new Error("the soak scenario needs BENCH_SOAK_RUNS_PER_SEC");
  const sampleEveryMs = number("BENCH_SAMPLE_EVERY_MS", 30_000);
  const point = await runPoint({ ...options.point, ratePerSec: rate, sampleEveryMs });
  const drift = throughputDrift(point.samples);
  const overload = overloadReason(point, options.point.durationMs);
  const headline =
    `${point.stepsPerSec.toFixed(0)} steps/s for ${(settings.durationMs / 60_000).toFixed(0)} min, ` +
    `throughput drift ${Number.isNaN(drift) ? "unknown" : `${(drift * 100).toFixed(1)}%`}` +
    (overload === null ? "; kept up throughout" : `; did not keep up: ${overload}`);
  const directory = await save("soak", [point], headline, { ratePerSec: rate, sampleEveryMs });
  await writeSamples(directory, point.samples);
} else {
  // PRD scale-out: the throughput ramp at each engine count, one result per count.
  const sustained: string[] = [];
  for (const engines of list("BENCH_ENGINE_COUNTS", [1, 2, 4])) {
    log(`--- ${String(engines)} engine(s) ---`);
    const result = await throughput(rates, p99LimitMs, {
      ...options,
      point: { ...options.point, engines },
    });
    await save(`scale-out-${String(engines)}-engines`, result.points, headlineOf(result), {
      engines,
    });
    sustained.push(
      `${String(engines)}: ${result.maxSustained === null ? "none" : result.maxSustained.stepsPerSec.toFixed(0)}`,
    );
  }
  console.log(`sustained steps/s by engine count: ${sustained.join(", ")}`);
}
