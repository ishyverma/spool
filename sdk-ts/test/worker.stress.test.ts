import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import {
  createTestDatabase,
  journal,
  memoryLogger,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;

beforeAll(async () => {
  db = await createTestDatabase();
  // Leases (30 s) outlast the test, so no run may legitimately execute a step twice: every
  // execution beyond the first would be a resend or replay bug in the SDK.
  engine = await TestEngine.start(db, { drainTimeoutMs: 200 });
});

afterAll(async () => {
  await engine.stop();
  await db.drop();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Worker under engine restarts", () => {
  it("runs every step of every run exactly once while the engine restarts mid-flight", async () => {
    const queue = `q-${randomUUID()}`;
    const RUNS = 60;
    const STEPS = ["fetch", "think", "write"] as const;
    const executions = new Map<string, number>();
    const logger = memoryLogger();
    const agent = workflow("agent", async (ctx, input: { n: number }) => {
      let total = input.n;
      for (const name of STEPS) {
        total = await ctx.step(name, async () => {
          const key = `${ctx.runId}:${name}`;
          executions.set(key, (executions.get(key) ?? 0) + 1);
          await pause(10 + Math.floor(Math.random() * 40));
          return total + 1;
        });
      }
      return { total };
    });
    const runIds = await Promise.all(
      Array.from({ length: RUNS }, (_, n) => engine.trigger("agent", queue, { n })),
    );

    const workers: Worker[] = Array.from({ length: 3 }, () =>
      engine.worker({ workflows: [agent], queue, concurrency: 4, logger }),
    );
    const inFlightAtRestart: number[] = [];
    try {
      for (let restart = 0; restart < 3; restart += 1) {
        await pause(150);
        inFlightAtRestart.push(workers.reduce((sum, w) => sum + w.activeRuns, 0));
        await engine.restart();
      }
      await waitFor(
        async () => {
          const [row] = await db.sql<{ done: number }[]>`
            SELECT count(*)::int AS done FROM runs
            WHERE id = ANY(${runIds}::uuid[]) AND status = 'succeeded'`;
          return row?.done === RUNS;
        },
        "every run to succeed",
        30_000,
      );
    } finally {
      await Promise.all(workers.map((w) => w.stop()));
    }

    for (const [n, runId] of runIds.entries()) {
      expect((await runStatus(db, runId)).output).toEqual({ total: n + STEPS.length });
      expect(await journal(db, runId)).toEqual(
        STEPS.map((name, seq) => ({ seq, name, output: n + seq + 1 })),
      );
    }
    const repeated = [...executions].filter(([, count]) => count !== 1);
    expect(repeated).toEqual([]);
    expect(executions.size).toBe(RUNS * STEPS.length);
    // Each restart cut streams with runs in progress, and every worker came back.
    expect(inFlightAtRestart.every((count) => count > 0)).toBe(true);
    expect(
      logger.entries.filter((e) => e.message === "connected to the engine").length,
    ).toBeGreaterThanOrEqual(3 * 2);
    expect(logger.entries.filter((e) => e.level === "error")).toEqual([]);
  });
});
