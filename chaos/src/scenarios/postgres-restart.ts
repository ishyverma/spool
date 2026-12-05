import { setTimeout as pause } from "node:timers/promises";
import postgres from "postgres";
import { engineErrors, newApiKey, startEngine, type RunningEngine } from "../harness/engine.js";
import { startLedger, type Ledger } from "../harness/ledger.js";
import type { JsonProcess } from "../harness/processes.js";
import { checkRuns, type CheckReport } from "./checker.js";
import { loadRuns, spawnWorker, terminalCount, triggerRetrying } from "./common.js";
import { LEDGERED_WORKFLOW, SLEEP_STEP_NAME } from "./ledgered.js";

export interface PostgresRestartOptions {
  readonly databaseUrl: string;
  /**
   * Restarts the Postgres server and resolves once it accepts connections again: a Docker
   * restart of the container, which stops the server at once, so it comes back through
   * crash recovery.
   */
  readonly restart: () => Promise<void>;
  readonly engines?: number;
  readonly workers?: number;
  readonly concurrency?: number;
  /** Runs triggered before the first restart; a new batch follows each restart. */
  readonly runs?: number;
  readonly steps?: number;
  readonly stepMs?: readonly [number, number];
  readonly sleepMs?: number;
  readonly restarts?: number;
  /** Load between restarts, so each one lands on work in progress. */
  readonly restartEveryMs?: number;
  readonly leaseSeconds?: number;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

export interface PostgresRestartResult {
  readonly report: CheckReport;
  readonly restarts: number;
  /** Steps recorded before each restart that must all still be there after it. */
  readonly committedBeforeRestarts: number;
  /** Of those, steps missing afterwards: lost commits. Must be 0. */
  readonly lostSteps: number;
  /** For each restart, from the server accepting connections to the next recorded step. */
  readonly resumeMs: readonly number[];
  readonly sleeps: number;
  /** Engines that exited during the outages instead of riding them out. */
  readonly enginesDied: number;
  readonly engineErrors: number;
  /** Warnings the engines logged about an unavailable database: the outages were seen. */
  readonly outageWarnings: number;
  readonly cleanExits: boolean;
}

/**
 * PRD chaos scenario: restart Postgres mid-load. Engines and workers keep running while the
 * server goes away and comes back; the engines must reconnect on their own (with backoff)
 * and carry on, every step committed before a restart must still be there after it, and
 * every run must finish exactly once, as the checker verifies against the ledger.
 */
export async function runPostgresRestart(
  options: PostgresRestartOptions,
): Promise<PostgresRestartResult> {
  const engineCount = options.engines ?? 2;
  const workers = options.workers ?? 3;
  const concurrency = options.concurrency ?? 4;
  const batch = options.runs ?? 20;
  const steps = options.steps ?? 6;
  const stepMs = options.stepMs ?? [50, 150];
  const restarts = options.restarts ?? 3;
  const restartEveryMs = options.restartEveryMs ?? 1_500;
  const leaseSeconds = options.leaseSeconds ?? 2;
  const log = options.log ?? (() => undefined);

  // The harness's own reads retry through the outage like any client.
  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const apiKey = newApiKey();
  const engines: RunningEngine[] = [];
  const processes: JsonProcess[] = [];
  let ledger: Ledger | undefined;
  try {
    ledger = await startLedger();
    for (let i = 0; i < engineCount; i++) {
      const engine = await startEngine(
        options.databaseUrl,
        {
          SPOOL_LEASE_SECONDS: String(leaseSeconds),
          SPOOL_REAPER_INTERVAL_MS: "100",
          SPOOL_POLL_INTERVAL_MS: "50",
          SPOOL_WAKER_INTERVAL_MS: "50",
          SPOOL_MAX_LEASE_EXPIRIES: "100",
        },
        apiKey,
      );
      engines.push(engine);
      processes.push(engine.process);
    }
    // Workers are spread over the engines, each on its own.
    const live: JsonProcess[] = [];
    for (let i = 0; i < workers; i++) {
      const engine = engines[i % engines.length];
      if (engine === undefined) throw new Error("no engine");
      const worker = spawnWorker(`worker-${String(i + 1)}`, {
        engine,
        ledgerUrl: ledger.url,
        stepMs,
        concurrency,
      });
      live.push(worker);
      processes.push(worker);
    }
    const first = engines[0];
    if (first === undefined) throw new Error("no engine");

    const runIds: string[] = [];
    const triggerBatch = async () => {
      const start = runIds.length;
      const ids = await Promise.all(
        Array.from({ length: batch }, (_, i) =>
          triggerRetrying(first, LEDGERED_WORKFLOW, {
            n: (start + i) * 100,
            steps,
            ...(options.sleepMs !== undefined && (start + i) % 2 === 0
              ? { sleepMs: options.sleepMs }
              : {}),
          }),
        ),
      );
      runIds.push(...ids);
    };

    let committedBeforeRestarts = 0;
    let lostSteps = 0;
    const resumeMs: number[] = [];
    for (let round = 0; round < restarts; round++) {
      await triggerBatch();
      await pause(restartEveryMs);
      const before = await journalKeys(sql, runIds);
      committedBeforeRestarts += before.size;
      log(`restarting Postgres with ${String(before.size)} steps recorded`);
      await options.restart();
      const upAt = Date.now();
      const stepsAtRestart = before.size;
      const after = await retrying(() => journalKeys(sql, runIds));
      for (const key of before) if (!after.has(key)) lostSteps += 1;
      // Resumed: the first step recorded after the server came back.
      const deadline = upAt + 60_000;
      for (;;) {
        const now = await retrying(() => journalKeys(sql, runIds));
        if (now.size > stepsAtRestart || (await done(sql, runIds))) break;
        if (Date.now() > deadline) throw new Error("no step recorded within 60 s of a restart");
        await pause(20);
      }
      resumeMs.push(Date.now() - upAt);
      log(`Postgres back; steps recorded again after ${String(resumeMs.at(-1))} ms`);
    }

    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    while (!(await done(sql, runIds))) {
      if (Date.now() > deadline) throw new Error("runs did not finish within the timeout");
      await pause(50);
    }

    const enginesDied = engines.filter((engine) => !engine.process.isRunning).length;
    for (const process of processes) process.signal("SIGTERM");
    const exits = await Promise.all(processes.map((p) => p.exited));
    const { runs, steps: journal } = await loadRuns(sql, runIds);
    return {
      report: checkRuns({ runs, steps: journal, effects: ledger.effects() }),
      restarts,
      committedBeforeRestarts,
      lostSteps,
      resumeMs,
      sleeps: journal.filter((step) => step.name === SLEEP_STEP_NAME).length,
      enginesDied,
      engineErrors: engines.reduce((sum, engine) => sum + engineErrors(engine).length, 0),
      outageWarnings: engines.reduce(
        (sum, engine) =>
          sum +
          engine.process.lines.filter(
            (line) =>
              typeof line === "object" &&
              line !== null &&
              "level" in line &&
              line.level === 40 &&
              "msg" in line &&
              typeof line.msg === "string" &&
              line.msg.includes("database unavailable"),
          ).length,
        0,
      ),
      cleanExits: exits.every((code) => code === 0),
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    await sql.end();
    await ledger?.close();
  }
}

async function done(sql: postgres.Sql, runIds: readonly string[]): Promise<boolean> {
  return (await retrying(() => terminalCount(sql, runIds))) === runIds.length;
}

/** Every recorded step of these runs, as `run:seq`. */
async function journalKeys(sql: postgres.Sql, runIds: readonly string[]): Promise<Set<string>> {
  const rows = await sql<{ key: string }[]>`
    SELECT run_id::text || ':' || seq AS key FROM steps WHERE run_id = ANY(${[...runIds]}::uuid[])`;
  return new Set(rows.map((row) => row.key));
}

/** The harness's own queries, retried while the server is still coming back. */
async function retrying<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 100) throw error;
      await pause(100);
    }
  }
}
