import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startWaker, type Waker } from "../../engine/src/loops/waker.js";
import { createMetrics } from "../../engine/src/observability/metrics.js";
import { transport } from "../../engine/test/support/server.js";
import { StreamWorker } from "../../engine/test/support/stream-worker.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import {
  createTestDatabase,
  memoryLogger,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
let waker: Waker;
const workers: Worker[] = [];
const streams: StreamWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db);
  waker = startWaker({
    sql: db.sql,
    intervalMs: 20,
    metrics: createMetrics(),
    logger: pino({ level: "silent" }),
  });
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
  await Promise.all(streams.splice(0).map((s) => s.disconnect()));
});

afterAll(async () => {
  await waker.stop();
  await engine.stop();
  await db.drop();
});

function start(options: Parameters<TestEngine["worker"]>[0]) {
  const worker = engine.worker(options);
  workers.push(worker);
  return worker;
}

async function waitForStatus(runId: string, status: string) {
  await waitFor(
    async () => (await runStatus(db, runId)).status === status,
    `run ${runId} to be ${status}`,
  );
}

async function stepsOf(runId: string) {
  return db.sql<{ seq: number; name: string; kind: string }[]>`
    SELECT seq, name, kind FROM steps WHERE run_id = ${runId} ORDER BY seq`;
}

async function taskCount(runId: string): Promise<number> {
  const [row] = await db.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM tasks WHERE run_id = ${runId}`;
  return row?.count ?? -1;
}

describe("ctx.sleep", () => {
  it("frees the worker while the run sleeps, then resumes it on another worker without re-running steps", async () => {
    const queue = `q-${randomUUID()}`;
    const calls = { before: 0, after: 0, quick: 0 };
    let releaseSleep: () => void = () => undefined;
    const slept = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });
    const napper = workflow("napper", async (ctx, input: { ms: number }) => {
      const before = await ctx.step("before", () => {
        calls.before += 1;
        return { at: "before" };
      });
      await ctx.sleep(input.ms);
      return ctx.step("after", () => {
        calls.after += 1;
        return { before: before.at, after: "after" };
      });
    });
    const quick = workflow("quick", async (ctx) => {
      await slept;
      return ctx.step("only", () => {
        calls.quick += 1;
        return "quick";
      });
    });

    // One slot: the second run can only start because the sleeping run gave its slot back.
    const first = start({ workflows: [napper, quick], queue, concurrency: 1 });
    const sleeper = await engine.trigger("napper", queue, { ms: 60_000 });
    await waitForStatus(sleeper, "sleeping");
    const other = await engine.trigger("quick", queue, {});
    releaseSleep();
    await waitForStatus(other, "succeeded");

    // Asleep: no task, no lease, and the worker holds nothing.
    expect(await taskCount(sleeper)).toBe(0);
    expect(first.activeRuns).toBe(0);

    await first.stop();
    const second = start({ workflows: [napper, quick], queue, concurrency: 1 });
    await db.sql`UPDATE waits SET wake_at = now() WHERE run_id = ${sleeper}`;
    await waitForStatus(sleeper, "succeeded");

    expect((await runStatus(db, sleeper)).output).toEqual({ before: "before", after: "after" });
    expect(calls).toEqual({ before: 1, after: 1, quick: 1 });
    expect(await stepsOf(sleeper)).toEqual([
      { seq: 0, name: "before", kind: "run" },
      { seq: 1, name: "(sleep)", kind: "sleep" },
      { seq: 2, name: "after", kind: "run" },
    ]);
    expect(second.activeRuns).toBe(0);
  });

  it("wakes after the time has passed on its own, and not before", async () => {
    const queue = `q-${randomUUID()}`;
    const napper = workflow("short-nap", async (ctx) => {
      await ctx.sleep("300ms");
      return ctx.step("after", () => "awake");
    });
    start({ workflows: [napper], queue });
    const runId = await engine.trigger("short-nap", queue, {});

    await waitForStatus(runId, "succeeded");

    // The database clock measured both ends: the sleep step's start, the run's finish.
    const [row] = await db.sql<{ sleptMs: number }[]>`
      SELECT extract(epoch FROM r.updated_at - s.started_at)::float8 * 1000 AS "sleptMs"
      FROM runs r JOIN steps s ON s.run_id = r.id AND s.kind = 'sleep'
      WHERE r.id = ${runId}`;
    expect(row?.sleptMs).toBeGreaterThanOrEqual(300);
  });

  it("handles a zero-length sleep and several sleeps in a row", async () => {
    const queue = `q-${randomUUID()}`;
    let ran = 0;
    const napper = workflow("naps", async (ctx) => {
      await ctx.sleep(0);
      await ctx.sleep("10ms");
      await ctx.sleep(0);
      return ctx.step("after", () => {
        ran += 1;
        return ran;
      });
    });
    start({ workflows: [napper], queue });
    const runId = await engine.trigger("naps", queue, {});

    await waitForStatus(runId, "succeeded");
    expect(ran).toBe(1);
    expect((await stepsOf(runId)).map((s) => s.kind)).toEqual(["sleep", "sleep", "sleep", "run"]);
  });

  it("is unaffected by its worker dying while the run sleeps", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("napper", queue, {});
    const doomed = new StreamWorker(transport(engine.url), {
      workerId: "doomed",
      queue,
      pull: 1,
      workflows: ["napper"],
    });
    streams.push(doomed);
    const task = await doomed.next("task");
    await doomed.report({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "before",
      output: { at: "before" },
    });
    const reply = await doomed.sleep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 1,
      durationMs: 0n,
    });
    expect(reply.case).toBe("ack");
    // The connection drops as a killed process's would.
    await doomed.disconnect();

    let after = 0;
    const napper = workflow("napper", async (ctx) => {
      await ctx.step("before", () => {
        throw new Error("a recorded step must not run again");
      });
      await ctx.sleep(0);
      return ctx.step("after", () => {
        after += 1;
        return "done";
      });
    });
    const logger = memoryLogger();
    start({ workflows: [napper], queue, logger });

    await waitForStatus(runId, "succeeded");
    expect(after).toBe(1);
    // Nobody waited for the dead worker's lease: the sleep had already given it up.
    expect(logger.entries.filter((e) => e.level === "error" || e.level === "warn")).toEqual([]);
  });
});
