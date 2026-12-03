import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startWaker, type Waker } from "../../engine/src/loops/waker.js";
import { createMetrics } from "../../engine/src/observability/metrics.js";
import { runClient } from "../../engine/test/support/server.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Duration } from "../src/duration.js";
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

function sendEvent(name: string, payload: Record<string, string | boolean>) {
  return runClient(engine.url).sendEvent({ tenantId: "t", name, payload });
}

/** The PRD's shape: plan, wait for a human, then act on the answer. */
function approvalFlow(counts: { plan: number; act: number }, timeout: Duration) {
  return workflow("approval-flow", async (ctx) => {
    const plan = await ctx.step("plan", () => {
      counts.plan += 1;
      return { action: "send report" };
    });
    const answer = await ctx.waitForEvent<{ runId: string; approved: boolean }>(
      "approval",
      { runId: ctx.runId },
      { timeout },
    );
    return ctx.step("act", () => {
      counts.act += 1;
      if (answer === null) return { done: false, reason: "no answer" };
      return { done: answer.approved, action: plan.action };
    });
  });
}

describe("ctx.waitForEvent", () => {
  it("frees the worker while waiting, then resumes with the event's payload", async () => {
    const queue = `q-${randomUUID()}`;
    const counts = { plan: 0, act: 0 };
    const worker = start({ workflows: [approvalFlow(counts, "1h")], queue });
    const runId = await engine.trigger("approval-flow", queue, {});
    await waitForStatus(runId, "waiting");
    // The engine commits the wait before the worker hears back, so the slot frees just after.
    await waitFor(() => worker.activeRuns === 0, "the worker to free the waiting run's slot");

    const sent = await sendEvent("approval", { runId, approved: true });

    expect(sent.resumed).toBe(1);
    await waitForStatus(runId, "succeeded");
    expect((await runStatus(db, runId)).output).toEqual({ done: true, action: "send report" });
    expect(counts).toEqual({ plan: 1, act: 1 });
  });

  it("returns null when no event arrives before the timeout", async () => {
    const queue = `q-${randomUUID()}`;
    const counts = { plan: 0, act: 0 };
    start({ workflows: [approvalFlow(counts, "200ms")], queue });
    const runId = await engine.trigger("approval-flow", queue, {});

    await waitForStatus(runId, "succeeded");

    expect((await runStatus(db, runId)).output).toEqual({ done: false, reason: "no answer" });
    expect(counts).toEqual({ plan: 1, act: 1 });
  });

  it("receives an event that arrived while the run was still on an earlier step", async () => {
    const queue = `q-${randomUUID()}`;
    let releasePlan: () => void = () => undefined;
    const planHeld = new Promise<void>((resolve) => {
      releasePlan = resolve;
    });
    const early = workflow("early", async (ctx) => {
      await ctx.step("plan", async () => {
        await planHeld;
        return 1;
      });
      return ctx.waitForEvent("approval", { runId: ctx.runId }, { timeout: "1h" });
    });
    const logger = memoryLogger();
    start({ workflows: [early], queue, logger });
    const runId = await engine.trigger("early", queue, {});
    await waitFor(
      async () =>
        (await db.sql`SELECT 1 FROM tasks WHERE run_id = ${runId} AND lease_owner IS NOT NULL`)
          .length === 1,
      "the run to start",
    );

    const sent = await sendEvent("approval", { runId, approved: true });
    expect(sent.resumed).toBe(0);
    releasePlan();

    await waitForStatus(runId, "succeeded");
    expect((await runStatus(db, runId)).output).toEqual({ runId, approved: true });
    expect(logger.entries.filter((e) => e.level === "error")).toEqual([]);
  });
});
