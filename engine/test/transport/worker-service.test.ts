import { randomUUID } from "node:crypto";
import { create, fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code, type Client } from "@connectrpc/connect";
import type { WorkerService } from "@spool/proto/spool/v1/workers_pb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf, outcomeOf } from "../support/errors.js";
import { runClient, startTestServer, TEST_API_KEY, workerClient } from "../support/server.js";

let db: TestDatabase;
let server: RunningServer;
let metrics: EngineMetrics;
let worker: Client<typeof WorkerService>;

beforeAll(async () => {
  db = await createTestDatabase();
  metrics = createMetrics();
  server = await startTestServer(db, { metrics });
  worker = workerClient(server.url);
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const json = (value: JsonValue) => fromJson(ValueSchema, value);

/** The hardcoded step the skeleton worker runs. */
function summarize(input: JsonValue): JsonValue {
  const topic =
    typeof input === "object" && input !== null && !Array.isArray(input) ? input.topic : undefined;
  return { summary: `notes on ${typeof topic === "string" ? topic : "nothing"}` };
}

async function trigger(queue: string, input: JsonValue): Promise<string> {
  const { runId } = await runClient(server.url, { binary: false }).triggerRun({
    tenantId: "t",
    workflow: "research-agent",
    queue,
    input: json(input),
  });
  return runId;
}

async function claimOne(queue: string, workerId = "worker-1") {
  const { tasks } = await worker.claimTasks({
    workerId,
    workflows: ["research-agent"],
    maxTasks: 1,
    queue,
  });
  const [task] = tasks;
  if (task === undefined) throw new Error(`nothing to claim on ${queue}`);
  return task;
}

async function fencedCount(): Promise<number> {
  const metric = await metrics.fencedCompletions.get();
  return metric.values[0]?.value ?? 0;
}

describe("walking skeleton", () => {
  it("a worker claims triggered runs, runs a step and completes them", async () => {
    const queue = `q-${randomUUID()}`;
    const topics = ["queues", "leases", "fencing", "idempotency", "backoff"];
    const runIds = await Promise.all(topics.map((topic) => trigger(queue, { topic })));

    // A worker with two free slots, polling until the queue is empty.
    let completed = 0;
    for (let round = 0; completed < topics.length; round++) {
      if (round > 50) throw new Error("the worker stopped making progress");
      const { tasks } = await worker.claimTasks({
        workerId: "skeleton-worker",
        workflows: ["research-agent"],
        maxTasks: 2,
        queue,
      });
      expect(tasks.length).toBeLessThanOrEqual(2);
      for (const task of tasks) {
        if (task.input === undefined) throw new Error("claimed task has no input");
        const output = summarize(toJson(ValueSchema, task.input));
        await worker.completeTask({
          taskId: task.taskId,
          workerId: "skeleton-worker",
          attempt: task.attempt,
          output: json(output),
        });
        completed++;
      }
    }

    const runs = await db.sql<{ id: string; status: string; output: unknown }[]>`
      SELECT id, status, output FROM runs WHERE id = ANY(${runIds}::uuid[])`;
    expect(runs).toHaveLength(topics.length);
    for (const [n, runId] of runIds.entries()) {
      expect(runs.find((run) => run.id === runId)).toMatchObject({
        status: "succeeded",
        output: { summary: `notes on ${String(topics[n])}` },
      });
    }
    const left = await db.sql`SELECT 1 FROM tasks WHERE queue = ${queue}`;
    expect(left).toHaveLength(0);
  });

  it("returns an empty list when nothing is ready", async () => {
    const { tasks } = await worker.claimTasks({
      workerId: "w",
      workflows: ["research-agent"],
      maxTasks: 10,
      queue: `q-${randomUUID()}`,
    });

    expect(tasks).toEqual([]);
  });

  it("hands a worker only the workflows it declares", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, 1);

    const { tasks } = await worker.claimTasks({
      workerId: "w",
      workflows: ["other-workflow"],
      maxTasks: 10,
      queue,
    });

    expect(tasks).toEqual([]);
  });

  it("rejects a stale completion with FAILED_PRECONDITION and counts it", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, { topic: "zombies" });
    const task = await claimOne(queue);
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
    const before = await fencedCount();

    const error = await connectErrorOf(
      worker.completeTask({
        taskId: task.taskId,
        workerId: "worker-1",
        attempt: task.attempt,
        output: json("late"),
      }),
    );

    expect(error.code).toBe(Code.FailedPrecondition);
    expect(error.rawMessage).toMatch(/no longer held/);
    expect(await fencedCount()).toBe(before + 1);
    const [run] = await db.sql`SELECT status FROM runs WHERE id = ${runId}`;
    expect(run).toEqual({ status: "queued" });
  });

  it("works over plain HTTP/1.1 JSON, with task ids as strings", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, { topic: "curl" });
    const post = (method: string, body: unknown) =>
      fetch(`${server.url}/spool.v1.WorkerService/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TEST_API_KEY}` },
        body: JSON.stringify(body),
      });

    const claimed = await post("ClaimTasks", {
      workerId: "curl",
      workflows: ["research-agent"],
      maxTasks: 1,
      queue,
    });
    const body: unknown = await claimed.json();
    expect(body).toMatchObject({ tasks: [{ runId, attempt: 1, input: { topic: "curl" } }] });
    // int64 travels as a JSON string, as proto3 JSON requires.
    const [task] = z.object({ tasks: z.array(z.object({ taskId: z.string() })) }).parse(body).tasks;

    const completed = await post("CompleteTask", {
      taskId: task?.taskId,
      workerId: "curl",
      attempt: 1,
      output: { ok: true },
    });

    expect(completed.status).toBe(200);
    const [run] = await db.sql`SELECT status, output FROM runs WHERE id = ${runId}`;
    expect(run).toEqual({ status: "succeeded", output: { ok: true } });
  });
});

describe("WorkerService validation", () => {
  const claim = { workerId: "w", workflows: ["research-agent"], maxTasks: 1 };
  const complete = { taskId: 1n, workerId: "w", attempt: 1, output: json(1) };

  it.each([
    ["maxTasks of 0", { ...claim, maxTasks: 0 }],
    ["maxTasks above the batch cap", { ...claim, maxTasks: 1001 }],
    ["an empty worker id", { ...claim, workerId: "" }],
    ["no workflows", { ...claim, workflows: [] }],
    ["an empty workflow", { ...claim, workflows: [""] }],
    ["a NUL in the worker id", { ...claim, workerId: "w\u0000" }],
  ])("rejects a claim with %s as INVALID_ARGUMENT", async (_, request) => {
    expect(await outcomeOf(worker.claimTasks(request))).toBe(Code.InvalidArgument);
  });

  it.each([
    ["task id 0", { ...complete, taskId: 0n }],
    ["a negative task id", { ...complete, taskId: -1n }],
    ["attempt 0", { ...complete, attempt: 0 }],
    ["no output", { taskId: 1n, workerId: "w", attempt: 1 }],
    ["an output over 256 KiB", { ...complete, output: json("x".repeat(256 * 1024)) }],
    [
      "a NaN output",
      {
        ...complete,
        output: create(ValueSchema, { kind: { case: "numberValue", value: Number.NaN } }),
      },
    ],
    ["an empty worker id", { ...complete, workerId: "" }],
  ])("rejects a completion with %s as INVALID_ARGUMENT", async (_, request) => {
    expect(await outcomeOf(worker.completeTask(request))).toBe(Code.InvalidArgument);
  });

  it("requires the API key", async () => {
    const anonymous = workerClient(server.url, { apiKey: null });

    expect(await outcomeOf(anonymous.claimTasks(claim))).toBe(Code.Unauthenticated);
    expect(await outcomeOf(anonymous.completeTask(complete))).toBe(Code.Unauthenticated);
  });
});

describe("WorkerService.ReportStep", () => {
  it("journals steps and hands them to the worker that takes over the run", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, { topic: "replay" });
    const first = await claimOne(queue, "worker-1");
    const lease = { taskId: first.taskId, workerId: "worker-1", attempt: first.attempt };

    const recorded = await worker.reportStep({
      ...lease,
      seq: 0,
      name: "plan",
      output: json({ queries: 2 }),
      durationMs: 120,
    });
    const repeated = await worker.reportStep({
      ...lease,
      seq: 0,
      name: "plan",
      output: json({ queries: 2 }),
      durationMs: 120,
    });
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
    await db.sql`UPDATE tasks SET lease_owner = NULL, lease_expires_at = NULL WHERE run_id = ${runId}`;
    const second = await claimOne(queue, "worker-2");

    expect(recorded.recorded).toBe(true);
    expect(repeated.recorded).toBe(false);
    expect(second.attempt).toBe(2);
    expect(second.journal.map((entry) => ({ seq: entry.seq, name: entry.name }))).toEqual([
      { seq: 0, name: "plan" },
    ]);
    const [entry] = second.journal;
    expect(entry?.output === undefined ? undefined : toJson(ValueSchema, entry.output)).toEqual({
      queries: 2,
    });
  });

  it("tells a stale worker and a changed workflow apart by the spool-error-code header", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, 1);
    const task = await claimOne(queue);
    const report = { taskId: task.taskId, attempt: task.attempt, output: json(1), durationMs: 0 };
    await worker.reportStep({ ...report, workerId: "worker-1", seq: 0, name: "plan" });

    const mismatch = await connectErrorOf(
      worker.reportStep({ ...report, workerId: "worker-1", seq: 0, name: "renamed" }),
    );
    const stale = await connectErrorOf(
      worker.reportStep({ ...report, workerId: "someone-else", seq: 1, name: "next" }),
    );
    const gap = await connectErrorOf(
      worker.reportStep({ ...report, workerId: "worker-1", seq: 5, name: "later" }),
    );

    expect(mismatch.code).toBe(Code.FailedPrecondition);
    expect(mismatch.metadata.get("spool-error-code")).toBe("STEP_MISMATCH");
    expect(stale.code).toBe(Code.FailedPrecondition);
    expect(stale.metadata.get("spool-error-code")).toBe("LEASE_LOST");
    expect(gap.code).toBe(Code.InvalidArgument);
    expect(gap.metadata.get("spool-error-code")).toBe("INVALID_ARGUMENT");
  });

  const report = {
    taskId: 1n,
    workerId: "w",
    attempt: 1,
    seq: 0,
    name: "plan",
    output: json(1),
    durationMs: 0,
  };

  it.each([
    ["a negative seq", { ...report, seq: -1 }],
    ["an empty step name", { ...report, name: "" }],
    ["a step name over 128 characters", { ...report, name: "x".repeat(129) }],
    ["a negative duration", { ...report, durationMs: -1 }],
    ["no output", { ...report, output: undefined }],
    ["an output over 256 KiB", { ...report, output: json("x".repeat(256 * 1024)) }],
    ["task id 0", { ...report, taskId: 0n }],
    ["attempt 0", { ...report, attempt: 0 }],
  ])("rejects a report with %s as INVALID_ARGUMENT", async (_, request) => {
    expect(await outcomeOf(worker.reportStep(request))).toBe(Code.InvalidArgument);
  });
});
