import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engineErrors } from "@spool/chaos/harness/engine";
import { waitUntil, type JsonProcess } from "@spool/chaos/harness/processes";
import type postgres from "postgres";
import { createBenchDatabase } from "./database.js";
import { enqueueBacklog, generateLoad, type BacklogResult, type LoadResult } from "./load.js";
import { startCluster, type PointConfig } from "./point.js";
import type { RunMeta } from "./report.js";
import { percentiles, type Percentiles } from "./stats.js";
import { BENCH_WORKFLOW } from "./workload.js";

/** The tenant that queues the backlog; every other tenant is a small one. */
export const NOISY_TENANT = "noisy";

export interface FairnessConfig extends Pick<
  PointConfig,
  | "adminUrl"
  | "stepsPerRun"
  | "stepMs"
  | "workers"
  | "engines"
  | "concurrency"
  | "engineEnv"
  | "keepDatabase"
> {
  /** Runs the noisy tenant queues, starting with the small tenants' load (PRD: 100k). */
  readonly backlogRuns: number;
  /** Small tenants, each triggering at `smallRunsPerSec` (PRD: 50 at 1 run/s). */
  readonly smallTenants: number;
  readonly smallRunsPerSec: number;
  /** How long the small tenants trigger runs. */
  readonly durationMs: number;
  /** How long to wait after their load for every small run to start before giving up. */
  readonly startTimeoutMs: number;
}

export interface FairnessResult {
  readonly backlog: BacklogResult;
  readonly small: {
    readonly load: LoadResult;
    readonly runs: number;
    /** Small runs that had not started when the wait for them gave up. */
    readonly unstarted: number;
    /** Enqueue-to-start of every small run that started, on the database clock. */
    readonly lagMs: Percentiles;
  };
  readonly noisy: {
    /** The noisy tenant's steps per second while the small tenants were triggering. */
    readonly stepsPerSec: number;
    /** Its runs still queued or running when the small tenants' load ended. */
    readonly leftAtEnd: number;
  };
  readonly engineErrors: number;
}

/**
 * The PRD's fairness scenario: one tenant queues a backlog as fast as the engine takes it
 * while many small tenants each trigger a run a second. Measures whether the small
 * tenants' runs are admitted and start promptly (enqueue-to-start), and what the noisy
 * tenant still gets done meanwhile.
 */
export async function runFairness(config: FairnessConfig): Promise<FairnessResult> {
  const db = await createBenchDatabase(config.adminUrl);
  const processes: JsonProcess[] = [];
  try {
    const { engines } = await startCluster(db.url, config, processes);
    const targets = engines.map((engine) => ({ url: engine.url, apiKey: engine.apiKey }));
    const [first] = targets;
    if (first === undefined) throw new RangeError("at least one engine is needed");
    const input = { steps: config.stepsPerRun, stepMs: config.stepMs };

    // The burst arrives while the small tenants trigger, as it would in production: the
    // noisy tenant keeps the queue as full as admission lets it during their whole load.
    const windowStart = await now(db.sql);
    const backlogDone = enqueueBacklog({
      target: first,
      workflow: BENCH_WORKFLOW,
      input,
      tenantId: NOISY_TENANT,
      runs: config.backlogRuns,
      concurrency: 64,
      timeoutMs: 600_000,
    });
    const load = await generateLoad({
      targets,
      workflow: BENCH_WORKFLOW,
      input,
      tenant: (n) => `small-${String(n % config.smallTenants).padStart(3, "0")}`,
      ratePerSec: config.smallTenants * config.smallRunsPerSec,
      durationMs: config.durationMs,
      maxInFlight: 512,
    });
    const windowEnd = await now(db.sql);
    const [left] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM tasks WHERE tenant_id = ${NOISY_TENANT}`;
    const backlog = await backlogDone;

    let unstarted = Number.NaN;
    try {
      await waitUntil(
        async () => {
          unstarted = await unstartedSmallRuns(db.sql);
          return unstarted === 0;
        },
        "every small tenant's run to start",
        config.startTimeoutMs,
      );
    } catch {
      // Reported: the small runs that never started are the result.
    }

    const lags = await db.sql<{ ms: number }[]>`
      SELECT extract(epoch FROM s.started_at - r.created_at)::float8 * 1000 AS ms
      FROM runs r JOIN steps s ON s.run_id = r.id AND s.seq = 0
      WHERE r.tenant_id <> ${NOISY_TENANT}`;
    const [counts] = await db.sql<{ runs: number; noisySteps: number }[]>`
      SELECT (SELECT count(*) FROM runs WHERE tenant_id <> ${NOISY_TENANT})::int AS runs,
             (SELECT count(*) FROM steps s JOIN runs r ON r.id = s.run_id
              WHERE r.tenant_id = ${NOISY_TENANT}
                AND s.finished_at BETWEEN ${windowStart} AND ${windowEnd})::int AS "noisySteps"`;
    const windowSeconds = (windowEnd.getTime() - windowStart.getTime()) / 1000;
    return {
      backlog,
      small: {
        load,
        runs: counts?.runs ?? 0,
        unstarted,
        // A negative lag can only come from rounding in the derived start; clamp it to zero.
        lagMs: percentiles(lags.map((row) => Math.max(0, row.ms))),
      },
      noisy: {
        stepsPerSec: (counts?.noisySteps ?? 0) / windowSeconds,
        leftAtEnd: left?.count ?? Number.NaN,
      },
      engineErrors: engines.reduce((sum, engine) => sum + engineErrors(engine).length, 0),
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    if (config.keepDatabase === true) {
      await db.sql.end();
      console.log(`kept the scenario's database: ${db.url}`);
    } else {
      await db.drop();
    }
  }
}

async function now(sql: postgres.Sql): Promise<Date> {
  const [row] = await sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (row === undefined) throw new Error("the clock query returned no row");
  return row.now;
}

async function unstartedSmallRuns(sql: postgres.Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM runs r
    WHERE r.tenant_id <> ${NOISY_TENANT}
      AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.run_id = r.id AND s.seq = 0)`;
  return row?.count ?? Number.NaN;
}

const ms = (value: number) => (Number.isNaN(value) ? "–" : `${value.toFixed(1)} ms`);

/** One line for the log and the summary's title. */
export function fairnessHeadline(result: FairnessResult): string {
  const { small, noisy } = result;
  const started =
    small.unstarted === 0
      ? "every small run started"
      : `${String(small.unstarted)} small runs never started`;
  return (
    `small tenants: p50 ${ms(small.lagMs.p50)}, p99 ${ms(small.lagMs.p99)} enqueue-to-start ` +
    `behind a ${String(result.backlog.accepted)}-run backlog (${started}); ` +
    `noisy tenant ${noisy.stepsPerSec.toFixed(0)} steps/s meanwhile`
  );
}

/** Writes `summary.md`, `result.json`, `meta.json` and `run.log` for one fairness run. */
export async function writeFairnessResults(
  root: string,
  meta: RunMeta,
  result: FairnessResult,
  logLines: readonly string[],
): Promise<string> {
  const directory = join(
    root,
    `${meta.date.slice(0, 10)}-${meta.scenario}-${meta.commit}${meta.dirty ? "-dirty" : ""}`,
  );
  await mkdir(directory, { recursive: true });
  const { backlog, small, noisy } = result;
  const lag = small.lagMs;
  const summary = `# ${meta.scenario}: ${fairnessHeadline(result)}

Commit \`${meta.commit}\`${meta.dirty ? " (with uncommitted changes)" : ""}, ${meta.date}.
${meta.hardware.cpu}, ${String(meta.hardware.cores)} cores, ${String(meta.hardware.memoryGiB)} GiB, ${meta.hardware.os}; Node ${meta.node}; PostgreSQL ${meta.postgres.server_version ?? "?"}.
${meta.notes === "" ? "" : `\n${meta.notes}\n`}
While ${String(meta.settings.smallTenants ?? "?")} small tenants triggered ${String(meta.settings.smallRunsPerSec ?? "?")} run/s each for ${(Number(meta.settings.durationMs) / 1000).toFixed(0)} s, the noisy tenant queued ${String(backlog.accepted)} runs as fast as the engine took them, in ${(backlog.ms / 1000).toFixed(1)} s (${String(backlog.shed)} of its triggers shed and retried).

| Small tenants' runs | Accepted | Shed (429) | Never started | Start p50 | p95 | p99 | max |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ${String(small.runs)} | ${String(small.load.accepted)} | ${String(small.load.shed)} | ${String(small.unstarted)} | ${ms(lag.p50)} | ${ms(lag.p95)} | ${ms(lag.p99)} | ${ms(lag.max)} |

The noisy tenant recorded ${noisy.stepsPerSec.toFixed(0)} steps/s while the small tenants triggered, and had ${String(noisy.leftAtEnd)} runs still queued or running when they stopped.

Enqueue-to-start is from the trigger's commit to the first step's start, both on the database clock.

Settings: ${Object.entries(meta.settings)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ")}.
Postgres: ${Object.entries(meta.postgres)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ")}.
`;
  await writeFile(join(directory, "summary.md"), summary);
  await writeFile(join(directory, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(directory, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  if (logLines.length > 0) await writeFile(join(directory, "run.log"), `${logLines.join("\n")}\n`);
  return directory;
}
