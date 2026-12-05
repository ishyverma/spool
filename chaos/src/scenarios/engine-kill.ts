import { setTimeout as pause } from "node:timers/promises";
import postgres from "postgres";
import {
  engineErrors,
  newApiKey,
  startEngine,
  type Endpoint,
  type RunningEngine,
} from "../harness/engine.js";
import { isEvent } from "../harness/events.js";
import { startLedger, type Ledger } from "../harness/ledger.js";
import type { JsonProcess } from "../harness/processes.js";
import { backendOf, startProxy, type Proxy } from "../harness/proxy.js";
import { checkRuns, type CheckReport } from "./checker.js";
import { loadRuns, spawnWorker, terminalCount, triggerRetrying } from "./common.js";
import { LEDGERED_WORKFLOW, SLEEP_STEP_NAME } from "./ledgered.js";

export interface EngineKillOptions {
  readonly databaseUrl: string;
  readonly engines?: number;
  readonly workers?: number;
  readonly concurrency?: number;
  readonly steps?: number;
  readonly stepMs?: readonly [number, number];
  /** Every second run sleeps this long between steps. */
  readonly sleepMs?: number;
  /** Time between one engine's kill and the next; each kill is measured before the next. */
  readonly killEveryMs?: number;
  readonly minKills?: number;
  /** Keep killing until at least this many runs were taken over after losing their lease. */
  readonly minTakeovers?: number;
  readonly leaseSeconds?: number;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

export interface EngineKillResult {
  readonly report: CheckReport;
  readonly kills: number;
  /** Runs held by a worker when an engine was killed, over all kills. */
  readonly heldAtKills: number;
  /**
   * Runs that do not sleep but started a second attempt: their worker lost the lease when
   * an engine died, and another engine's reaper and claims gave the run to a worker again.
   * The rest reconnected through another engine in time and kept their lease.
   */
  readonly takeovers: number;
  /**
   * For each kill, how long until every run held at that moment moved again: recorded its
   * next step or finished. The PRD's bound is the lease plus 1 s, plus here the longest
   * step, which a run has to finish before it can show it moved.
   */
  readonly recoveryMs: readonly number[];
  readonly boundMs: number;
  readonly sleeps: number;
  /** Connections the proxy sent to an engine that had just died: clients reconnected. */
  readonly refusedConnections: number;
  readonly engineErrors: number;
  readonly cleanExits: boolean;
}

interface HeldRun {
  readonly runId: string;
  readonly steps: number;
}

/**
 * PRD chaos scenario: `kill -9` an engine replica. Several engines share the database and
 * one API key behind a round-robin proxy (the load balancer); clients and most workers
 * talk to that proxy. Each engine also has one worker pinned to it, as a worker deployed
 * beside its engine would be, which can reach only that engine's slot. At an interval a
 * random engine is killed, and its replacement starts only after the lease has run out.
 *
 * Each kill is timed: every run a worker held at that moment must move again within the
 * lease plus 1 s (plus its step's own time). Load-balanced workers reconnect through another
 * engine and keep their leases; the pinned worker cannot, so its runs are always taken over
 * by another engine's reaper and claims. Every run must still finish exactly once, which
 * the checker verifies against the ledger.
 */
export async function runEngineKill(options: EngineKillOptions): Promise<EngineKillResult> {
  const engineCount = options.engines ?? 3;
  const workers = options.workers ?? 3;
  const concurrency = options.concurrency ?? 4;
  const steps = options.steps ?? 4;
  const stepMs = options.stepMs ?? [50, 150];
  const killEveryMs = options.killEveryMs ?? 2_500;
  const minKills = options.minKills ?? 4;
  const minTakeovers = options.minTakeovers ?? 1;
  const leaseSeconds = options.leaseSeconds ?? 1;
  const log = options.log ?? (() => undefined);
  const boundMs = leaseSeconds * 1000 + 1000 + stepMs[1];
  // As many runs at a time as the load-balanced workers have slots, so a run taken from a
  // pinned worker never waits behind a backlog for a free slot: the time measured is the
  // takeover, not queueing.
  const batch = workers * concurrency;

  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const apiKey = newApiKey();
  const engineEnv = {
    SPOOL_LEASE_SECONDS: String(leaseSeconds),
    SPOOL_REAPER_INTERVAL_MS: "100",
    SPOOL_POLL_INTERVAL_MS: "50",
    SPOOL_WAKER_INTERVAL_MS: "50",
    SPOOL_MAX_LEASE_EXPIRIES: "100",
  };
  const engines: RunningEngine[] = [];
  const processes: JsonProcess[] = [];
  let ledger: Ledger | undefined;
  let proxy: Proxy | undefined;
  const slotProxies: Proxy[] = [];
  const startOne = async () => {
    const engine = await startEngine(options.databaseUrl, engineEnv, apiKey);
    processes.push(engine.process);
    return engine;
  };

  try {
    ledger = await startLedger();
    for (let i = 0; i < engineCount; i++) engines.push(await startOne());
    proxy = await startProxy(() =>
      engines.filter((e) => e.process.isRunning).map((e) => backendOf(e.url)),
    );
    const endpoint: Endpoint = { url: proxy.url, apiKey };
    // A run that sleeps is claimed again on each wake, so only runs that never sleep tell
    // a takeover by their attempt number.
    const nonSleeping = new Set<string>();
    const takenOver = new Set<string>();
    const isLaterAttempt = isEvent("attempt", (event) => event.attempt > 1);
    const watchAttempts = (line: unknown) => {
      if (isLaterAttempt(line) && nonSleeping.has(line.runId)) takenOver.add(line.runId);
    };
    const live: JsonProcess[] = [];
    const addWorker = (name: string, url: string) => {
      const worker = spawnWorker(
        name,
        { engine: { url, apiKey }, ledgerUrl: ledger?.url ?? "", stepMs, concurrency },
        watchAttempts,
      );
      live.push(worker);
      processes.push(worker);
    };
    for (let i = 0; i < workers; i++) addWorker(`worker-${String(i + 1)}`, proxy.url);
    for (let slot = 0; slot < engineCount; slot++) {
      const slotProxy = await startProxy(() => {
        const engine = engines[slot];
        return engine?.process.isRunning === true ? [backendOf(engine.url)] : [];
      });
      slotProxies.push(slotProxy);
      addWorker(`pinned-${String(slot + 1)}`, slotProxy.url);
    }

    const runIds: string[] = [];
    const triggerBatch = async () => {
      const first = runIds.length;
      await Promise.all(
        Array.from({ length: batch }, async (_, i) => {
          const sleeps = options.sleepMs !== undefined && (first + i) % 2 === 0;
          const id = await triggerRetrying(endpoint, LEDGERED_WORKFLOW, {
            n: (first + i) * 100,
            steps,
            ...(sleeps ? { sleepMs: options.sleepMs } : {}),
          });
          if (!sleeps) nonSleeping.add(id);
          runIds.push(id);
        }),
      );
    };
    await triggerBatch();

    const recoveryMs: number[] = [];
    let heldAtKills = 0;
    const deadline = Date.now() + (options.timeoutMs ?? 300_000);
    for (;;) {
      await pause(killEveryMs);
      const done = (await terminalCount(sql, runIds)) === runIds.length;
      if (done && recoveryMs.length >= minKills && takenOver.size >= minTakeovers) break;
      if (done) await triggerBatch();
      if (Date.now() > deadline)
        throw new Error(
          `runs did not finish within the timeout (${String(recoveryMs.length)} kills)`,
        );

      const slot = Math.floor(Math.random() * engines.length);
      const victim = engines[slot];
      if (victim === undefined) continue;
      const held = await heldRuns(sql, runIds);
      victim.process.signal("SIGKILL");
      const killedAt = Date.now();
      await victim.process.exited;
      // The replacement starts once the lease has run out, so the pinned worker's runs
      // can only be taken over by the other engines.
      const replacement = pause(leaseSeconds * 1000 + 500)
        .then(startOne)
        .then((engine) => {
          engines[slot] = engine;
        });
      const recovered = await waitForMovement(sql, held, killedAt, boundMs * 3);
      await replacement;
      heldAtKills += held.length;
      recoveryMs.push(recovered);
      log(
        `killed engine ${String(slot + 1)}: ${String(held.length)} runs held, all moved again in ${String(recovered)} ms`,
      );
    }

    for (const process of [...live, ...engines.map((e) => e.process)]) process.signal("SIGTERM");
    const exits = await Promise.all(
      [...live, ...engines.map((e) => e.process)].map((p) => p.exited),
    );
    const { runs, steps: journal } = await loadRuns(sql, runIds);
    return {
      report: checkRuns({ runs, steps: journal, effects: ledger.effects() }),
      kills: recoveryMs.length,
      heldAtKills,
      takeovers: takenOver.size,
      recoveryMs,
      boundMs,
      sleeps: journal.filter((step) => step.name === SLEEP_STEP_NAME).length,
      refusedConnections: proxy.stats.refused,
      engineErrors: processes.reduce((sum, process) => sum + engineErrors({ process }).length, 0),
      cleanExits: exits.every((code) => code === 0),
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    await proxy?.close();
    for (const slotProxy of slotProxies) await slotProxy.close();
    await sql.end();
    await ledger?.close();
  }
}

/** Runs a worker holds right now, with how many steps each has recorded. */
async function heldRuns(sql: postgres.Sql, runIds: readonly string[]): Promise<HeldRun[]> {
  return [
    ...(await sql<HeldRun[]>`
      SELECT t.run_id AS "runId",
             (SELECT count(*)::int FROM steps s WHERE s.run_id = t.run_id) AS steps
      FROM tasks t
      WHERE t.run_id = ANY(${[...runIds]}::uuid[]) AND t.lease_owner IS NOT NULL`),
  ];
}

/**
 * Milliseconds from the kill until every held run recorded another step or finished.
 * Polled every 20 ms, so a result is at most that late. Gives up at `limitMs` and returns
 * the time waited, which then exceeds the bound and fails the scenario.
 */
async function waitForMovement(
  sql: postgres.Sql,
  held: readonly HeldRun[],
  killedAt: number,
  limitMs: number,
): Promise<number> {
  const pending = new Map(held.map((run) => [run.runId, run.steps]));
  while (pending.size > 0 && Date.now() - killedAt < limitMs) {
    const rows = await sql<{ runId: string; steps: number; finished: boolean }[]>`
      SELECT r.id AS "runId",
             (SELECT count(*)::int FROM steps s WHERE s.run_id = r.id) AS steps,
             r.status IN ('succeeded', 'failed', 'cancelled') AS finished
      FROM runs r WHERE r.id = ANY(${[...pending.keys()]}::uuid[])`;
    for (const row of rows) {
      const before = pending.get(row.runId);
      if (row.finished || (before !== undefined && row.steps > before)) pending.delete(row.runId);
    }
    if (pending.size > 0) await pause(20);
  }
  return Date.now() - killedAt;
}
