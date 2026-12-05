import { setTimeout as pause } from "node:timers/promises";
import postgres from "postgres";
import { engineErrors, startEngine } from "../harness/engine.js";
import { isEvent } from "../harness/events.js";
import { startLedger, type Ledger } from "../harness/ledger.js";
import type { JsonProcess } from "../harness/processes.js";
import { backendOf, startProxy, type Proxy, type Toxics } from "../harness/proxy.js";
import { checkRuns, type CheckReport } from "./checker.js";
import { loadRuns, spawnWorker, terminalCount, triggerRetrying } from "./common.js";
import { LEDGERED_WORKFLOW } from "./ledgered.js";

/** The PRD's faults: 500 ms latency and 5% loss, plus a rare reset. */
export const PRD_TOXICS: Toxics = {
  latencyMs: 500,
  jitterMs: 100,
  lossRate: 0.05,
  // Linux's minimum retransmission timeout is 200 ms; a lost packet on a 1 s round trip
  // waits longer, so this errs on the slow side.
  retransmitMs: 1_000,
  resetRate: 0.002,
};

export interface NetworkFaultsOptions {
  readonly databaseUrl: string;
  readonly toxics?: Toxics;
  readonly workers?: number;
  readonly concurrency?: number;
  /** Runs in each phase: first without faults, then with them. */
  readonly runs?: number;
  readonly steps?: number;
  readonly stepMs?: readonly [number, number];
  readonly leaseSeconds?: number;
  /**
   * During the faulty phase, also reset a connection this often, at the next chunk a worker
   * sends, so every run of the scenario cuts off requests in flight. 0 for none.
   */
  readonly resetEveryMs?: number;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

export interface Phase {
  readonly runs: number;
  readonly ms: number;
  readonly stepsPerSecond: number;
}

export interface NetworkFaultsResult {
  readonly report: CheckReport;
  readonly clean: Phase;
  readonly faulty: Phase;
  /** Connections the proxy reset during the faulty phase; workers reconnected each time. */
  readonly resets: number;
  readonly connections: number;
  /** Socket errors the proxy saw, by side and code: breaks it did not inject. */
  readonly socketErrors: Readonly<Record<string, number>>;
  /** Effects attempted again under a key the ledger had already applied. */
  readonly duplicateCalls: number;
  /** What the workers warned or erred about, with how often: the faults as they saw them. */
  readonly workerWarnings: Readonly<Record<string, number>>;
  readonly engineErrors: number;
  readonly cleanExits: boolean;
}

/**
 * PRD chaos scenario: 500 ms latency and 5% packet loss between workers and engine. The
 * workers reach the engine only through the harness's proxy. The same workload runs twice,
 * first over a clean network and then with the toxics on. Throughput must drop; correctness
 * must not: the checker verifies every run of both phases against the ledger.
 */
export async function runNetworkFaults(
  options: NetworkFaultsOptions,
): Promise<NetworkFaultsResult> {
  const toxics = options.toxics ?? PRD_TOXICS;
  const workers = options.workers ?? 3;
  const concurrency = options.concurrency ?? 4;
  const batch = options.runs ?? 24;
  const steps = options.steps ?? 4;
  const stepMs = options.stepMs ?? [20, 60];
  // A heartbeat's round trip is over a second with these faults, and a lost packet adds
  // another: the lease must outlast several of them, as it would on a link this bad.
  const leaseSeconds = options.leaseSeconds ?? 10;
  const log = options.log ?? (() => undefined);

  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const processes: JsonProcess[] = [];
  let ledger: Ledger | undefined;
  let proxy: Proxy | undefined;
  try {
    ledger = await startLedger();
    const engine = await startEngine(options.databaseUrl, {
      SPOOL_LEASE_SECONDS: String(leaseSeconds),
      SPOOL_REAPER_INTERVAL_MS: "100",
      SPOOL_POLL_INTERVAL_MS: "50",
    });
    processes.push(engine.process);
    const target = backendOf(engine.url);
    proxy = await startProxy(() => [target]);
    const workerWarnings: Record<string, number> = {};
    const isWarning = isEvent("log", (event) => event.level === "warn" || event.level === "error");
    const countWarnings = (line: unknown) => {
      if (!isWarning(line)) return;
      const key = line.error === undefined ? line.message : `${line.message}: ${line.error}`;
      workerWarnings[key] = (workerWarnings[key] ?? 0) + 1;
    };
    for (let i = 0; i < workers; i++) {
      processes.push(
        spawnWorker(
          `worker-${String(i + 1)}`,
          {
            engine: { url: proxy.url, apiKey: engine.apiKey },
            ledgerUrl: ledger.url,
            stepMs,
            concurrency,
          },
          countWarnings,
        ),
      );
    }

    const runIds: string[] = [];
    const deadline = Date.now() + (options.timeoutMs ?? 300_000);
    // Clients trigger directly: the faults are between workers and the engine.
    const phase = async (name: string): Promise<Phase> => {
      const first = runIds.length;
      const started = Date.now();
      const ids = await Promise.all(
        Array.from({ length: batch }, (_, i) =>
          triggerRetrying(engine, LEDGERED_WORKFLOW, { n: (first + i) * 100, steps }),
        ),
      );
      runIds.push(...ids);
      while ((await terminalCount(sql, ids)) < ids.length) {
        if (Date.now() > deadline) throw new Error(`the ${name} phase did not finish in time`);
        await pause(20);
      }
      const ms = Date.now() - started;
      const result = { runs: batch, ms, stepsPerSecond: (batch * steps * 1000) / ms };
      log(`${name}: ${String(batch)} runs in ${String(ms)} ms`);
      return result;
    };

    const clean = await phase("clean network");
    proxy.setToxics(toxics);
    const resetsBefore = proxy.stats.resets;
    const resetEveryMs = options.resetEveryMs ?? 2_000;
    const armer =
      resetEveryMs > 0
        ? setInterval(() => {
            proxy?.armReset();
          }, resetEveryMs)
        : undefined;
    const faulty = await phase("faulty network").finally(() => {
      clearInterval(armer);
    });
    const resets = proxy.stats.resets - resetsBefore;
    proxy.setToxics(undefined);

    // What the faulty phase did, before shutdown adds its own closed connections.
    const socketErrors = { ...proxy.stats.errors };
    const warnings = { ...workerWarnings };
    const connections = proxy.stats.connections;
    // Workers first, so none reconnects to an engine that has stopped listening.
    const [engineProcess, ...workerProcesses] = processes;
    for (const process of workerProcesses) process.signal("SIGTERM");
    const exits = await Promise.all(workerProcesses.map((p) => p.exited));
    engineProcess?.signal("SIGTERM");
    exits.push(await engine.process.exited);
    const { runs, steps: journal } = await loadRuns(sql, runIds);
    return {
      report: checkRuns({ runs, steps: journal, effects: ledger.effects() }),
      clean,
      faulty,
      resets,
      connections,
      socketErrors,
      duplicateCalls: ledger.calls.filter((call) => !call.applied).length,
      workerWarnings: warnings,
      engineErrors: engineErrors(engine).length,
      cleanExits: exits.every((code) => code === 0),
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    await proxy?.close();
    await sql.end();
    await ledger?.close();
  }
}
