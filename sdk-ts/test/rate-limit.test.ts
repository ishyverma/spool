import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startWaker, type Waker } from "../../engine/src/loops/waker.js";
import { createMetrics } from "../../engine/src/observability/metrics.js";
import { setRateLimit } from "../../engine/src/store/limits.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { createTestDatabase, runStatus, TestEngine, type TestDatabase } from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
let waker: Waker;
const workers: Worker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db);
  // Wakes parked runs promptly, as the engine's own waker would on its interval.
  waker = startWaker({
    sql: db.sql,
    intervalMs: 20,
    metrics: createMetrics(),
    logger: pino({ level: "silent" }),
  });
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await waker.stop();
  await engine.stop();
  await db.drop();
});

describe("rate-limited model calls end to end", () => {
  it("keeps to the limit, parks the runs that must wait and calls each model once", async () => {
    const queue = `q-${randomUUID()}`;
    const key = `provider-${randomUUID()}`;
    // A burst of two, then five calls a second.
    await setRateLimit(db.sql, key, 2, 5);
    const callTimes: number[] = [];
    const agent = workflow("rated", async (ctx, input: { n: number }) => {
      const before = await ctx.step("prepare", () => input.n);
      return ctx.llm(
        "answer",
        () => {
          callTimes.push(performance.now());
          return { output: before * 10, model: "m", inputTokens: 1, outputTokens: 1 };
        },
        { rateLimit: key },
      );
    });
    workers.push(engine.worker({ workflows: [agent], queue, concurrency: 8 }));

    const started = performance.now();
    const runIds: string[] = [];
    for (let n = 0; n < 6; n++) runIds.push(await engine.trigger("rated", queue, { n }));
    await waitFor(
      async () => {
        const statuses = await Promise.all(runIds.map((id) => runStatus(db, id)));
        return statuses.every((run) => run.status === "succeeded");
      },
      "every rate-limited run to finish",
      15_000,
    );

    // One model call per run, never repeated by the replays that followed each park.
    expect(callTimes).toHaveLength(6);
    // Two at once, then one every 200 ms: the sixth no sooner than 800 ms in.
    const last = Math.max(...callTimes) - started;
    expect(last).toBeGreaterThanOrEqual(700);
    const outputs = await Promise.all(runIds.map((id) => runStatus(db, id)));
    expect(outputs.map((run) => run.output)).toEqual([0, 10, 20, 30, 40, 50]);
    const steps = await db.sql<{ kind: string; count: number }[]>`
      SELECT kind, count(*)::int AS count FROM steps
      WHERE run_id = ANY(${runIds}::uuid[]) GROUP BY kind ORDER BY kind`;
    expect(steps).toEqual([
      { kind: "llm", count: 6 },
      { kind: "rate", count: 6 },
      { kind: "run", count: 6 },
    ]);
    // One token per run, each with its own place: two at once, then 200 ms apart. A token
    // taken twice, or two runs promised the same one, would break the spacing.
    const waits = await db.sql<{ waitMs: number }[]>`
      SELECT (output->>'waitMs')::float8 AS "waitMs" FROM steps
      WHERE run_id = ANY(${runIds}::uuid[]) AND kind = 'rate' ORDER BY 1`;
    const sorted = waits.map((row) => row.waitMs);
    expect(sorted.slice(0, 2)).toEqual([0, 0]);
    for (let n = 3; n < sorted.length; n++) {
      expect((sorted[n] ?? 0) - (sorted[n - 1] ?? 0)).toBeGreaterThan(100);
    }
  });
});
