import { killChildrenOnSignals } from "../harness/processes.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import postgres from "postgres";
import { runDuplicateTrigger } from "./duplicate-trigger.js";
import { runEngineKill } from "./engine-kill.js";
import { runNetworkFaults } from "./network-faults.js";
import { runPostgresRestart } from "./postgres-restart.js";
import { runWorkerKill } from "./worker-kill.js";
import { runZombie } from "./zombie.js";

/**
 * Runs one chaos scenario against DATABASE_URL and exits 1 if the checker finds anything.
 * `make chaos-long` uses it for the PRD's long worker-kill run; knobs are environment
 * variables so the same code runs at CI length and at full length.
 */
function setting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number`);
  return value;
}

/** Percentiles of a list of measurements, for the printed summary. */
function summarize(values: readonly number[]): Record<string, number> {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/**
 * `docker restart -t 0`: the server is stopped at once and comes back through crash
 * recovery. Resolves once it accepts connections again.
 */
async function restartContainer(container: string, url: string): Promise<void> {
  await promisify(execFile)("docker", ["restart", "-t", "0", container]);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const probe = postgres(url, { max: 1, connect_timeout: 2, onnotice: () => undefined });
    try {
      await probe`SELECT 1`;
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      await probe.end();
    }
  }
}

// Ctrl+C or SIGTERM stops the scenario's engine and workers too.
killChildrenOnSignals();

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === "") {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const scenario = process.argv[2];
const log = (line: string) => {
  console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
};

let violations: readonly string[];
let summary: Record<string, unknown>;
if (scenario === "worker-kill") {
  const result = await runWorkerKill({
    databaseUrl,
    workers: setting("CHAOS_WORKERS", 3),
    concurrency: setting("CHAOS_CONCURRENCY", 4),
    runs: setting("CHAOS_RUNS", 30),
    steps: setting("CHAOS_STEPS", 4),
    stepMs: [setting("CHAOS_STEP_MIN_MS", 30), setting("CHAOS_STEP_MAX_MS", 120)],
    ...(process.env.CHAOS_SLEEP_MS === undefined || process.env.CHAOS_SLEEP_MS === ""
      ? {}
      : { sleepMs: setting("CHAOS_SLEEP_MS", 0) }),
    killEveryMs: setting("CHAOS_KILL_EVERY_MS", 700),
    minKills: setting("CHAOS_MIN_KILLS", 0),
    leaseSeconds: setting("CHAOS_LEASE_SECONDS", 1),
    timeoutMs: setting("CHAOS_TIMEOUT_MS", 3_600_000),
    log,
  });
  violations = result.report.violations;
  summary = { ...result, report: { runs: result.report.runs, effects: result.report.effects } };
} else if (scenario === "engine-kill") {
  const result = await runEngineKill({
    databaseUrl,
    engines: setting("CHAOS_ENGINES", 3),
    workers: setting("CHAOS_WORKERS", 3),
    concurrency: setting("CHAOS_CONCURRENCY", 4),
    steps: setting("CHAOS_STEPS", 6),
    stepMs: [setting("CHAOS_STEP_MIN_MS", 50), setting("CHAOS_STEP_MAX_MS", 150)],
    sleepMs: setting("CHAOS_SLEEP_MS", 100),
    killEveryMs: setting("CHAOS_KILL_EVERY_MS", 2_000),
    minKills: setting("CHAOS_MIN_KILLS", 4),
    minTakeovers: setting("CHAOS_MIN_TAKEOVERS", 1),
    leaseSeconds: setting("CHAOS_LEASE_SECONDS", 1),
    timeoutMs: setting("CHAOS_TIMEOUT_MS", 3_600_000),
    log,
  });
  const slowest = Math.max(...result.recoveryMs);
  violations = [
    ...result.report.violations,
    ...(slowest > result.boundMs
      ? [
          `a kill took ${String(slowest)} ms to recover, over the ${String(result.boundMs)} ms bound`,
        ]
      : []),
    ...(result.engineErrors > 0
      ? [`the engines logged ${String(result.engineErrors)} errors`]
      : []),
  ];
  summary = {
    ...result,
    recoveryMs: summarize(result.recoveryMs),
    report: { runs: result.report.runs, effects: result.report.effects },
  };
} else if (scenario === "postgres-restart") {
  const container = process.env.CHAOS_PG_CONTAINER ?? "spool-postgres-1";
  const result = await runPostgresRestart({
    databaseUrl,
    restart: () => restartContainer(container, databaseUrl),
    restarts: setting("CHAOS_RESTARTS", 3),
    runs: setting("CHAOS_RUNS", 20),
    steps: setting("CHAOS_STEPS", 6),
    sleepMs: setting("CHAOS_SLEEP_MS", 100),
    restartEveryMs: setting("CHAOS_RESTART_EVERY_MS", 1_500),
    log,
  });
  violations = [
    ...result.report.violations,
    ...(result.lostSteps > 0 ? [`${String(result.lostSteps)} committed steps lost`] : []),
    ...(result.enginesDied > 0 ? [`${String(result.enginesDied)} engines died`] : []),
    ...(result.engineErrors > 0
      ? [`the engines logged ${String(result.engineErrors)} errors`]
      : []),
  ];
  summary = {
    ...result,
    resumeMs: summarize(result.resumeMs),
    report: { runs: result.report.runs, effects: result.report.effects },
  };
} else if (scenario === "network-faults") {
  const result = await runNetworkFaults({
    databaseUrl,
    runs: setting("CHAOS_RUNS", 24),
    steps: setting("CHAOS_STEPS", 4),
    workers: setting("CHAOS_WORKERS", 3),
    concurrency: setting("CHAOS_CONCURRENCY", 4),
    leaseSeconds: setting("CHAOS_LEASE_SECONDS", 10),
    log,
  });
  violations = [
    ...result.report.violations,
    ...(result.faulty.stepsPerSecond >= result.clean.stepsPerSecond
      ? ["throughput did not drop with the faults on: were they applied?"]
      : []),
    ...(result.engineErrors > 0 ? [`the engine logged ${String(result.engineErrors)} errors`] : []),
    ...Object.keys(result.workerWarnings)
      .filter(
        (warning) =>
          !warning.startsWith("the stream to the engine failed") &&
          warning !== "the engine closed the stream",
      )
      .map((warning) => `a worker logged: ${warning}`),
  ];
  summary = { ...result, report: { runs: result.report.runs, effects: result.report.effects } };
} else if (scenario === "duplicate-trigger") {
  const result = await runDuplicateTrigger({
    databaseUrl,
    rounds: setting("CHAOS_ROUNDS", 20),
    concurrent: setting("CHAOS_CONCURRENT", 100),
    killEvery: setting("CHAOS_KILL_EVERY", 2),
    log,
  });
  violations = [
    ...result.violations,
    ...(result.engineErrors > 0
      ? [`the engines logged ${String(result.engineErrors)} errors`]
      : []),
  ];
  summary = { ...result, violations: result.violations.length };
} else if (scenario === "zombie") {
  const result = await runZombie({ databaseUrl, log });
  violations = result.report.violations;
  summary = { ...result, report: { runs: result.report.runs, effects: result.report.effects } };
} else {
  console.error(
    "usage: main.js worker-kill|engine-kill|postgres-restart|network-faults|duplicate-trigger|zombie",
  );
  process.exit(2);
}

console.log(JSON.stringify(summary, null, 2));
for (const violation of violations) console.log(`✗ ${violation}`);
console.log(
  violations.length === 0 ? "✓ no violations" : `${String(violations.length)} violation(s)`,
);
process.exit(violations.length === 0 ? 0 : 1);
