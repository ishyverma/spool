import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import postgres from "postgres";
import { engineErrors, newApiKey, startEngine, type RunningEngine } from "../harness/engine.js";
import type { JsonProcess } from "../harness/processes.js";
import { backendOf, startProxy, type Proxy } from "../harness/proxy.js";
import { triggerRetrying } from "./common.js";
import { LEDGERED_WORKFLOW } from "./ledgered.js";

export interface DuplicateTriggerOptions {
  readonly databaseUrl: string;
  readonly engines?: number;
  /** Keys tried, one burst each. */
  readonly rounds?: number;
  /** Concurrent triggers per key. */
  readonly concurrent?: number;
  /** Kill an engine in the middle of every this-many'th burst; 0 for never. */
  readonly killEvery?: number;
  readonly log?: (line: string) => void;
}

export interface DuplicateTriggerResult {
  readonly rounds: number;
  readonly triggers: number;
  /** Bursts in which an engine was killed while the triggers were in flight. */
  readonly killedDuring: number;
  /** Triggers that failed at first (their engine died) and were sent again. */
  readonly retried: number;
  /** Empty when each key made exactly one run, one task, and every answer named that run. */
  readonly violations: readonly string[];
  readonly engineErrors: number;
}

/**
 * PRD chaos scenario: duplicate triggers with one idempotency key, 100 at once. They are
 * spread over several engines through the round-robin proxy, and in some bursts an engine
 * is killed while they are in flight; a client whose request fails sends it again with the
 * same key. However they interleave, each key must create exactly one run with one task,
 * and every trigger must answer with that run's id.
 */
export async function runDuplicateTrigger(
  options: DuplicateTriggerOptions,
): Promise<DuplicateTriggerResult> {
  const engineCount = options.engines ?? 3;
  const rounds = options.rounds ?? 20;
  const concurrent = options.concurrent ?? 100;
  const killEvery = options.killEvery ?? 2;
  const log = options.log ?? (() => undefined);

  const sql = postgres(options.databaseUrl, { max: 2, onnotice: () => undefined });
  const apiKey = newApiKey();
  const engines: RunningEngine[] = [];
  const processes: JsonProcess[] = [];
  let proxy: Proxy | undefined;
  const startOne = async () => {
    const engine = await startEngine(options.databaseUrl, {}, apiKey);
    processes.push(engine.process);
    return engine;
  };
  try {
    for (let i = 0; i < engineCount; i++) engines.push(await startOne());
    proxy = await startProxy(() =>
      engines.filter((e) => e.process.isRunning).map((e) => backendOf(e.url)),
    );
    const endpoint = { url: proxy.url, apiKey };

    const violations: string[] = [];
    let killedDuring = 0;
    let failedAttempts = 0;
    for (let round = 0; round < rounds; round++) {
      const key = `duplicate-${randomUUID()}`;
      const input = { n: round, steps: 1 };
      const burst = Promise.all(
        Array.from({ length: concurrent }, () =>
          triggerRetrying(endpoint, LEDGERED_WORKFLOW, input, key, 50, () => {
            failedAttempts += 1;
          }),
        ),
      );
      if (killEvery > 0 && round % killEvery === 0) {
        // Into the burst: some triggers are on the victim, some committed, some not.
        await pause(5);
        const slot = Math.floor(Math.random() * engines.length);
        const victim = engines[slot];
        if (victim !== undefined) {
          victim.process.signal("SIGKILL");
          killedDuring += 1;
          engines[slot] = await startOne();
        }
      }
      const ids = new Set(await burst);
      const [row] = await sql<{ runs: number; tasks: number }[]>`
        SELECT count(*)::int AS runs,
               (SELECT count(*)::int FROM tasks t JOIN runs r2 ON r2.id = t.run_id
                WHERE r2.idempotency_key = ${key}) AS tasks
        FROM runs WHERE idempotency_key = ${key}`;
      if (ids.size !== 1) violations.push(`key ${key}: answered with ${String(ids.size)} run ids`);
      if (row?.runs !== 1) violations.push(`key ${key}: ${String(row?.runs)} runs`);
      if (row?.tasks !== 1) violations.push(`key ${key}: ${String(row?.tasks)} tasks`);
      if (round % 10 === 9) log(`${String(round + 1)} bursts of ${String(concurrent)}`);
    }

    for (const engine of engines) engine.process.signal("SIGTERM");
    await Promise.all(engines.map((e) => e.process.exited));
    return {
      rounds,
      triggers: rounds * concurrent,
      killedDuring,
      retried: failedAttempts,
      violations,
      engineErrors: processes.reduce((sum, process) => sum + engineErrors({ process }).length, 0),
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    await proxy?.close();
    await sql.end();
  }
}
