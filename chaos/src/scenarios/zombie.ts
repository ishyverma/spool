import postgres from "postgres";
import { engineErrors, isEngineLog, startEngine, triggerRun } from "../harness/engine.js";
import { isEvent, isWorkerEvent, type WorkerEvent } from "../harness/events.js";
import { startLedger, type Ledger } from "../harness/ledger.js";
import { waitUntil, type JsonProcess } from "../harness/processes.js";
import { checkRuns, type CheckReport } from "./checker.js";
import { loadRuns, spawnWorker, terminalCount, type WorkerSettings } from "./common.js";
import { LEDGERED_WORKFLOW, stepName } from "./ledgered.js";

export interface ZombieOptions {
  readonly databaseUrl: string;
  readonly stepMs?: number;
  readonly leaseSeconds?: number;
  readonly log?: (line: string) => void;
}

export interface ZombieResult {
  readonly report: CheckReport;
  /** Steps the zombie began after it was resumed: must be none. */
  readonly stepsStartedAfterResume: number;
  /** The zombie learnt it had lost the run (LEASE_LOST) after it was resumed. */
  readonly zombieStopped: boolean;
  /** Late reports the engine rejected by fencing; 0 when a heartbeat stopped the zombie first. */
  readonly fencedAtEngine: number;
  /** Ledger calls for the step the zombie was paused in: its own and the rescuer's. */
  readonly callsForPausedStep: number;
  readonly engineErrors: number;
}

/**
 * PRD chaos scenario: pause a worker past its lease (SIGSTOP, as `docker pause` does), let
 * another worker take the run over, and resume the paused one while the other still holds
 * the run. The zombie wakes up mid-step believing it holds the run; its late work must
 * change nothing: no step recorded, no step started, no second effect, no second
 * completion. Fencing stops it in one of two places, depending on which of its overdue
 * timers fires first: the engine rejects its late step report, or its next heartbeat is
 * told the lease is gone. Both are reported.
 */
export async function runZombie(options: ZombieOptions): Promise<ZombieResult> {
  const stepMs = options.stepMs ?? 800;
  const leaseSeconds = options.leaseSeconds ?? 1;
  const log = options.log ?? (() => undefined);
  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const processes: JsonProcess[] = [];
  let ledger: Ledger | undefined;
  const zombieEvents: WorkerEvent[] = [];
  try {
    ledger = await startLedger();
    const engine = await startEngine(options.databaseUrl, {
      SPOOL_LEASE_SECONDS: String(leaseSeconds),
      SPOOL_REAPER_INTERVAL_MS: "100",
      SPOOL_POLL_INTERVAL_MS: "50",
    });
    processes.push(engine.process);
    const settings: WorkerSettings = {
      engine,
      ledgerUrl: ledger.url,
      stepMs: [stepMs, stepMs],
      concurrency: 1,
    };

    const zombie = spawnWorker("zombie", settings, (line) => {
      if (isWorkerEvent(line)) zombieEvents.push(line);
    });
    processes.push(zombie);
    await zombie.waitForLine(
      isEvent("log", (e) => e.message === "connected to the engine"),
      "the zombie to connect",
    );
    const runId = await triggerRun(engine, LEDGERED_WORKFLOW, { n: 0, steps: 3 });
    await zombie.waitForLine(
      isEvent("executing", (e) => e.step === stepName(1)),
      "the zombie to start step-1",
    );
    zombie.signal("SIGSTOP");
    log(`zombie paused in step-1 of run ${runId}`);

    const rescuer = spawnWorker("rescuer", settings);
    processes.push(rescuer);
    // Resume while the rescuer holds the run, past the step the zombie froze in: without
    // fencing, the zombie's report would be accepted and it would go on to step-2 too.
    await rescuer.waitForLine(
      isEvent("executing", (e) => e.step === stepName(2)),
      "the rescuer to take the run over and reach step-2",
      leaseSeconds * 1000 + stepMs * 2 + 15_000,
    );
    log("rescuer holds the run and is in step-2; resuming the zombie");

    const eventsBeforeResume = zombieEvents.length;
    zombie.signal("SIGCONT");
    const stopped = await zombie
      .waitForLine(
        isEvent("log", (e) => e.code === "LEASE_LOST"),
        "the zombie to learn it lost the run",
        10_000,
      )
      .then(
        () => true,
        () => false,
      );
    await waitUntil(
      async () => (await terminalCount(sql, [runId])) === 1,
      "the rescuer to finish the run",
      stepMs * 3 + 15_000,
    );

    for (const worker of [zombie, rescuer]) worker.signal("SIGTERM");
    engine.process.signal("SIGTERM");
    await Promise.all(processes.map((p) => p.exited));

    const { runs, steps } = await loadRuns(sql, [runId]);
    const pausedKey = `${runId}:1`;
    return {
      report: checkRuns({ runs, steps, effects: ledger.effects() }),
      stepsStartedAfterResume: zombieEvents
        .slice(eventsBeforeResume)
        .filter((e) => e.event === "executing").length,
      zombieStopped: stopped,
      fencedAtEngine: engine.process.lines.filter(
        (l) => isEngineLog(l) && l.msg === "stale request rejected: lease lost",
      ).length,
      callsForPausedStep: ledger.calls.filter((c) => c.key === pausedKey).length,
      engineErrors: engineErrors(engine).length,
    };
  } finally {
    for (const process of processes) {
      process.signal("SIGCONT");
      process.signal("SIGKILL");
    }
    await Promise.all(processes.map((p) => p.exited));
    await sql.end();
    await ledger?.close();
  }
}
