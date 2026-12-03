import postgres from "postgres";
import { serverSettings } from "./database.js";
import type { PointResult } from "./point.js";
import { collectMeta, writeResults } from "./report.js";
import { latency, throughput, type ScenarioOptions } from "./scenarios.js";

/**
 * `make bench SCENARIO=throughput|latency`. Runs against DATABASE_URL's server, creating
 * and dropping one database per point; knobs are BENCH_* variables (see bench/README.md).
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

const scenario = process.argv[2];
const adminUrl = process.env.DATABASE_URL;
if (
  adminUrl === undefined ||
  adminUrl === "" ||
  (scenario !== "throughput" && scenario !== "latency")
) {
  console.error("usage: DATABASE_URL=… main.js throughput|latency");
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
    concurrency: settings.concurrency,
    drainTimeoutMs: settings.drainTimeoutMs,
    engineEnv: { SPOOL_DB_POOL_SIZE: String(settings.dbPoolSize) },
    pgContainer,
  },
};

let points: readonly PointResult[];
let headline: string;
if (scenario === "throughput") {
  const result = await throughput(
    list("BENCH_RATES", [10, 25, 50, 100, 150, 200, 300, 400, 600, 800, 1000, 1200, 1500, 2000]),
    p99LimitMs,
    options,
  );
  points = result.points;
  const sustained = result.maxSustained;
  const fast = result.maxWithinLatency;
  headline =
    sustained === null
      ? "no rate was sustained"
      : `${sustained.stepsPerSec.toFixed(0)} steps/s sustained (p99 enqueue-to-start ${sustained.dispatchLagMs.p99.toFixed(1)} ms); ` +
        (fast === null
          ? `no load met p99 under ${String(p99LimitMs)} ms`
          : `${fast.stepsPerSec.toFixed(0)} steps/s with p99 under ${String(p99LimitMs)} ms`);
  headline +=
    result.stoppedBecause === null
      ? "; the highest rate tried was still sustained"
      : `; next rate over capacity: ${result.stoppedBecause}`;
} else {
  const max = number("BENCH_MAX_STEPS_PER_SEC", 0);
  if (max === 0)
    throw new Error("the latency scenario needs BENCH_MAX_STEPS_PER_SEC from a throughput run");
  points = await latency(max, [0.25, 0.5, 0.75], options);
  headline = `latency at 25/50/75% of ${String(max)} steps/s`;
}

const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
const pgSettings = await serverSettings(admin);
await admin.end();
const meta = await collectMeta(scenario, pgSettings, { ...settings, p99LimitMs }, pgContainer);
const { directory } = await writeResults(
  process.env.BENCH_RESULTS_DIR ?? "results",
  meta,
  points,
  p99LimitMs,
  headline,
  logLines,
);
log(headline);
log(`results in ${directory}`);
