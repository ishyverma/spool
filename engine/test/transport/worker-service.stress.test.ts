import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startReaper } from "../../src/loops/reaper.js";
import { createMetrics } from "../../src/observability/metrics.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { startBackendKiller, victimPool } from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { startTestServer, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const STEPS = 5;
const SLOTS = 3;
const RUNS = 60;

interface Execution {
  readonly runId: string;
  readonly seq: number;
  readonly attempt: number;
}

type Task = ReturnType<StreamWorker["tasks"]>[number];

/**
 * Six worker processes, each a stream with three slots, run five-step runs the way the
 * SDK will: replay the journal, run the remaining steps, complete, pull one more. Two of
 * them die mid-run on every second task they take (the connection drops after one new
 * step) and come back as a new connection; their abandoned leases expire and the reaper
 * hands the runs on. The deaths follow a fixed rule, not chance, so every run of the test
 * exercises the dangerous paths it asserts on.
 */
async function runFleet(sql: postgres.Sql, queue: string) {
  const server = await startTestServer(db, { sql, leaseMs: 400, pollIntervalMs: 5 });
  const reaper = startReaper({
    sql: db.sql,
    intervalMs: 20,
    metrics: createMetrics(),
    logger: pino({ level: "silent" }),
  });
  const executions: Execution[] = [];
  const journals: string[][] = [];
  const overPulled: string[] = [];
  let deaths = 0;
  let finished = false;
  const deadline = Date.now() + 50_000;

  const done = async () => {
    const [row] = await db.sql<{ left: number }[]>`
      SELECT count(*)::int AS left FROM runs WHERE tenant_id = ${queue} AND status <> 'succeeded'`;
    return row?.left === 0;
  };

  /** Sends a request until it is answered with anything but a retryable failure. */
  async function settle(send: () => ReturnType<StreamWorker["report"]>) {
    for (let tries = 0; ; tries++) {
      const reply = await send();
      if (reply.case !== "failure" || !reply.value.retryable || tries > 200) return reply;
    }
  }

  /** `dieBefore`: the step at which the connection drops, leaving the run half done. */
  async function runTask(
    worker: StreamWorker,
    task: Task,
    dieBefore: number | undefined,
  ): Promise<"died" | "ok"> {
    journals.push(task.journal.map((e) => e.name));
    const lease = { taskId: task.taskId, attempt: task.attempt };
    for (let seq = task.journal.length; seq < STEPS; seq++) {
      if (seq === dieBefore) return "died";
      executions.push({ runId: task.runId, seq, attempt: task.attempt });
      const reply = await settle(() =>
        worker.report({
          ...lease,
          seq,
          name: `step-${String(seq)}`,
          output: { attempt: task.attempt },
        }),
      );
      if (reply.case === "failure") return "ok"; // Lease lost: drop the task.
    }
    await settle(() => worker.complete({ ...lease, output: "done" }));
    return "ok";
  }

  async function workerProcess(id: string, flaky: boolean): Promise<void> {
    let taken = 0;
    while (!finished) {
      const worker = new StreamWorker(transport(server.url), {
        workerId: `${id}-${randomUUID()}`,
        queue,
        workflows: ["w"],
        pull: SLOTS,
      });
      // Shared by the slot loops below, so it lives in an object TypeScript cannot narrow.
      const state = { inFlight: 0, died: false };
      const slots = Array.from({ length: SLOTS }, async () => {
        while (!finished && !state.died && !worker.isEnded) {
          if (Date.now() > deadline) throw new Error("runs did not all finish within 50 s");
          let task: Task;
          try {
            task = await worker.next("task", () => true, 200);
          } catch {
            continue; // Nothing within 200 ms, or the stream ended: check and wait again.
          }
          state.inFlight++;
          if (state.inFlight > SLOTS) overPulled.push(id);
          taken++;
          // After one new step, so the run is left with a partial journal for the next worker.
          const dieBefore = flaky && taken % 2 === 0 ? task.journal.length + 1 : undefined;
          const outcome = await runTask(worker, task, dieBefore);
          state.inFlight--;
          // A pull after another slot died is harmless: that stream is about to be dropped.
          if (outcome === "died") state.died = true;
          else worker.pull(1);
        }
      });
      await Promise.all(slots);
      await worker.disconnect();
      if (state.died) deaths++;
    }
  }

  const monitor = (async () => {
    while (!finished) {
      try {
        if (await done()) finished = true;
      } catch {
        // The monitor's own query may hit a killed connection only if it used the victim pool.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();

  try {
    await Promise.all([
      ...["a", "b", "c", "d"].map((id) => workerProcess(id, false)),
      ...["flaky-1", "flaky-2"].map((id) => workerProcess(id, true)),
      monitor,
    ]);
  } finally {
    finished = true;
    await reaper.stop();
    await server.close();
  }
  return { executions, journals, overPulled, deaths };
}

async function seed(queue: string): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < RUNS; n++) {
    const { runId } = await triggerRun(db.sql, {
      tenantId: queue,
      workflow: "w",
      queue,
      input: n,
      idempotencyKey: undefined,
    });
    ids.push(runId);
  }
  return ids;
}

async function expectDurable(
  runIds: readonly string[],
  result: Awaited<ReturnType<typeof runFleet>>,
) {
  expect(result.overPulled).toEqual([]);
  const steps = await db.sql<{ runId: string; seq: number; name: string; attempt: number }[]>`
    SELECT run_id AS "runId", seq, name, (output->>'attempt')::int AS attempt
    FROM steps WHERE run_id = ANY(${[...runIds]}::uuid[])`;
  expect(steps).toHaveLength(runIds.length * STEPS);
  for (const s of steps) {
    expect(s.name).toBe(`step-${String(s.seq)}`);
    const reExecuted = result.executions.filter(
      (e) => e.runId === s.runId && e.seq === s.seq && e.attempt > s.attempt,
    );
    expect(reExecuted).toEqual([]);
  }
  for (const names of result.journals) {
    expect(names).toEqual(names.map((_, seq) => `step-${String(seq)}`));
  }
}

describe("worker streams under failure", () => {
  it("finish every run through workers that die mid-run, never over-pulling or re-running a step", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seed(queue);

    const result = await runFleet(db.sql, queue);

    await expectDurable(runIds, result);
    // The dangerous paths really happened.
    expect(result.deaths).toBeGreaterThan(2);
    expect(result.journals.filter((n) => n.length > 0 && n.length < STEPS).length).toBeGreaterThan(
      2,
    );
  });

  it("hold the same guarantees while the engine's database connections are killed", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seed(queue);
    const pool = victimPool(db.url, 20);
    const killer = startBackendKiller(db.url, 10);

    let result: Awaited<ReturnType<typeof runFleet>>;
    try {
      result = await runFleet(pool, queue);
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await pool.end();
    }

    await expectDurable(runIds, result);
  });
});
