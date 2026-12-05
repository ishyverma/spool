import { killChildrenOnSignals } from "../harness/processes.js";
import { runEngineKill } from "./engine-kill.js";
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
} else if (scenario === "zombie") {
  const result = await runZombie({ databaseUrl, log });
  violations = result.report.violations;
  summary = { ...result, report: { runs: result.report.runs, effects: result.report.effects } };
} else {
  console.error("usage: main.js worker-kill|engine-kill|zombie");
  process.exit(2);
}

console.log(JSON.stringify(summary, null, 2));
for (const violation of violations) console.log(`✗ ${violation}`);
console.log(
  violations.length === 0 ? "✓ no violations" : `${String(violations.length)} violation(s)`,
);
process.exit(violations.length === 0 ? 0 : 1);
