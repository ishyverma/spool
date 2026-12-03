import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmPrices } from "../../src/domain/llm.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { reportStep, type ReportStepCommand } from "../../src/services/report-step.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;
const prices: LlmPrices = new Map([["claude-sonnet-5-5", { input: 3, output: 15 }]]);

async function claimedTask(): Promise<TaskAssignment> {
  const queue = `q-${randomUUID()}`;
  await triggerRun(db.sql, {
    tenantId: "t",
    workflow: "w",
    queue,
    input: {},
    idempotencyKey: undefined,
  });
  const [task] = await claimAssignments(
    db.sql,
    { workerId: "worker-1", queue, workflows: ["w"], maxTasks: 1 },
    LEASE_MS,
  );
  if (task === undefined) throw new Error("nothing to claim");
  return task;
}

function plainStep(task: TaskAssignment): ReportStepCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq: 0,
    name: "plan",
    output: { plan: ["search"] },
    durationMs: 1200,
  };
}

function llmStep(task: TaskAssignment, model = "claude-sonnet-5-5"): ReportStepCommand {
  return { ...plainStep(task), llm: { model, inputTokens: 1000, outputTokens: 200 } };
}

async function stepRow(runId: string) {
  const [row] = await db.sql<
    {
      kind: string;
      model: string | null;
      tokensIn: number | null;
      tokensOut: number | null;
      costUsd: string | null;
      latencyMs: number;
    }[]
  >`
    SELECT kind, model, tokens_in AS "tokensIn", tokens_out AS "tokensOut",
           cost_usd::text AS "costUsd",
           round(extract(epoch FROM finished_at - started_at) * 1000)::int AS "latencyMs"
    FROM steps WHERE run_id = ${runId}`;
  return row;
}

async function counted(metrics: EngineMetrics) {
  const tokens = (await metrics.llmTokens.get()).values.map((v) => ({
    labels: v.labels,
    value: v.value,
  }));
  const cost = (await metrics.llmCostUsd.get()).values.map((v) => ({
    labels: v.labels,
    value: v.value,
  }));
  return { tokens, cost };
}

describe("model call steps", () => {
  it("records the model, tokens, latency and the cost priced from the engine's table", async () => {
    const task = await claimedTask();
    const metrics = createMetrics();

    await reportStep({ sql: db.sql, metrics, leaseMs: LEASE_MS, llmPrices: prices }, llmStep(task));

    expect(await stepRow(task.runId)).toEqual({
      kind: "llm",
      model: "claude-sonnet-5-5",
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: "0.006000",
      latencyMs: 1200,
    });
    expect(await counted(metrics)).toEqual({
      tokens: [
        { labels: { model: "claude-sonnet-5-5", direction: "input" }, value: 1000 },
        { labels: { model: "claude-sonnet-5-5", direction: "output" }, value: 200 },
      ],
      cost: [{ labels: { model: "claude-sonnet-5-5" }, value: 0.006 }],
    });
  });

  it("records a model without a configured price with no cost, and counts only its tokens", async () => {
    const task = await claimedTask();
    const metrics = createMetrics();

    await reportStep(
      { sql: db.sql, metrics, leaseMs: LEASE_MS, llmPrices: prices },
      llmStep(task, "unpriced-model"),
    );

    expect(await stepRow(task.runId)).toMatchObject({ model: "unpriced-model", costUsd: null });
    expect((await counted(metrics)).cost).toEqual([]);
  });

  it("counts a step's usage once, however many times its report is resent", async () => {
    const task = await claimedTask();
    const metrics = createMetrics();
    const deps = { sql: db.sql, metrics, leaseMs: LEASE_MS, llmPrices: prices };

    const results = await Promise.all(
      Array.from({ length: 8 }, () => reportStep(deps, llmStep(task))),
    );

    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    const { tokens } = await counted(metrics);
    expect(tokens.map((t) => t.value)).toEqual([1000, 200]);
  });

  it("records an ordinary step as kind run, with no model columns", async () => {
    const task = await claimedTask();

    await reportStep(
      { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS, llmPrices: prices },
      plainStep(task),
    );

    expect(await stepRow(task.runId)).toMatchObject({
      kind: "run",
      model: null,
      tokensIn: null,
      costUsd: null,
    });
  });
});
