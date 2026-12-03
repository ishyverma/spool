import postgres from "postgres";
import { engineErrors, startEngine, triggerRun } from "../harness/engine.js";
import { isWorkerEvent } from "../harness/events.js";
import { startLedger, type Ledger } from "../harness/ledger.js";
import type { JsonProcess } from "../harness/processes.js";
import { checkRuns, type CheckReport } from "./checker.js";
import { loadRuns, spawnWorker, terminalCount, type WorkerSettings } from "./common.js";
import { LEDGERED_WORKFLOW, SLEEP_STEP_NAME } from "./ledgered.js";

export interface WorkerKillOptions {
  readonly databaseUrl: string;
  /** Worker processes alive at any time; each killed one is replaced at once. */
  readonly workers?: number;
  readonly concurrency?: number;
  /** Runs per batch. */
  readonly runs?: number;
  readonly steps?: number;
  readonly stepMs?: readonly [number, number];
  /** Every second run sleeps this long between steps; none sleep when unset. */
  readonly sleepMs?: number;
  readonly killEveryMs?: number;
  /** Keep triggering batches of runs until at least this many kills (the long version). */
  readonly minKills?: number;
  readonly leaseSeconds?: number;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

export interface WorkerKillResult {
  readonly report: CheckReport;
  readonly kills: number;
  /** Effects attempted again under a key the ledger had already applied: steps re-run. */
  readonly duplicateCalls: number;
  /** Steps a worker got from the journal instead of running: replays after a kill. */
  readonly replayedSteps: number;
  /** Sleeps recorded: runs parked and woken while workers were being killed. */
  readonly sleeps: number;
  readonly engineErrors: number;
  readonly cleanExits: boolean;
}

/**
 * PRD chaos scenario: `kill -9` a random worker at a fixed interval while runs execute, and
 * replace it, so capacity stays the same. Every run must still finish exactly once, with
 * each step's effect in the ledger exactly once, as the checker verifies against both
 * Spool's database and the ledger.
 */
export async function runWorkerKill(options: WorkerKillOptions): Promise<WorkerKillResult> {
  const workers = options.workers ?? 3;
  const concurrency = options.concurrency ?? 4;
  const batch = options.runs ?? 30;
  const steps = options.steps ?? 4;
  const killEveryMs = options.killEveryMs ?? 700;
  const minKills = options.minKills ?? 0;
  const leaseSeconds = options.leaseSeconds ?? 1;
  const log = options.log ?? (() => undefined);

  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const live = new Set<JsonProcess>();
  const all: JsonProcess[] = [];
  let ledger: Ledger | undefined;
  let replayedSteps = 0;
  const countReplays = (line: unknown) => {
    if (isWorkerEvent(line) && line.event === "replayed") replayedSteps += 1;
  };
  try {
    ledger = await startLedger();
    const engine = await startEngine(options.databaseUrl, {
      SPOOL_LEASE_SECONDS: String(leaseSeconds),
      SPOOL_REAPER_INTERVAL_MS: "100",
      SPOOL_POLL_INTERVAL_MS: "50",
      SPOOL_WAKER_INTERVAL_MS: "50",
      // Kills are random, so one run can lose several workers in a row; the scenario is
      // about recovery, not the expiry cap (tested on its own).
      SPOOL_MAX_LEASE_EXPIRIES: "100",
    });
    all.push(engine.process);
    const settings: WorkerSettings = {
      engine,
      ledgerUrl: ledger.url,
      stepMs: options.stepMs ?? [30, 120],
      concurrency,
    };
    let spawned = 0;
    const spawn = () => {
      spawned += 1;
      const worker = spawnWorker(`worker-${String(spawned)}`, settings, countReplays);
      live.add(worker);
      all.push(worker);
    };
    for (let i = 0; i < workers; i++) spawn();

    const runIds: string[] = [];
    const triggerBatch = async () => {
      const first = runIds.length;
      const ids = await Promise.all(
        Array.from({ length: batch }, (_, i) =>
          triggerRun(engine, LEDGERED_WORKFLOW, {
            n: (first + i) * 100,
            steps,
            ...(options.sleepMs !== undefined && (first + i) % 2 === 0
              ? { sleepMs: options.sleepMs }
              : {}),
          }),
        ),
      );
      runIds.push(...ids);
      log(`triggered ${String(batch)} runs (${String(runIds.length)} in all)`);
    };
    await triggerBatch();

    let kills = 0;
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, killEveryMs));
      const done = (await terminalCount(sql, runIds)) === runIds.length;
      if (done && kills >= minKills) break;
      if (done) await triggerBatch();
      if (Date.now() > deadline)
        throw new Error(`runs did not finish within the timeout (${String(kills)} kills)`);
      const victims = [...live];
      const victim = victims[Math.floor(Math.random() * victims.length)];
      if (victim === undefined) continue;
      victim.signal("SIGKILL");
      live.delete(victim);
      kills += 1;
      spawn();
      if (kills % 50 === 0) log(`${String(kills)} kills`);
    }

    for (const worker of live) worker.signal("SIGTERM");
    engine.process.signal("SIGTERM");
    const exits = await Promise.all([...live, engine.process].map((p) => p.exited));
    const { runs, steps: journal } = await loadRuns(sql, runIds);
    const report = checkRuns({ runs, steps: journal, effects: ledger.effects() });
    return {
      report,
      kills,
      duplicateCalls: ledger.calls.filter((c) => !c.applied).length,
      replayedSteps,
      sleeps: journal.filter((step) => step.name === SLEEP_STEP_NAME).length,
      engineErrors: engineErrors(engine).length,
      cleanExits: exits.every((code) => code === 0),
    };
  } finally {
    for (const process of all) process.signal("SIGKILL");
    await Promise.all(all.map((p) => p.exited));
    await sql.end();
    await ledger?.close();
  }
}
