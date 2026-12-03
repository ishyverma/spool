import { randomUUID } from "node:crypto";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { LimitsService } from "@spool/proto/spool/v1/limits_pb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { wakeDueWaits } from "../../src/store/waits.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, transport } from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";

let db: TestDatabase;
let server: RunningServer;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db);
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const limits = () => createClient(LimitsService, transport(server.url));

async function codeOf(call: Promise<unknown>): Promise<Code | undefined> {
  try {
    await call;
    return undefined;
  } catch (error) {
    return ConnectError.from(error).code;
  }
}

/** A worker on its own queue holding `runs` freshly triggered runs. */
async function workerWithRuns(runs: number) {
  const queue = `q-${randomUUID()}`;
  for (let n = 0; n < runs; n++) {
    await runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", queue, input: json(n) });
  }
  const worker = new StreamWorker(transport(server.url), {
    workerId: `w-${randomUUID()}`,
    queue,
    pull: runs,
  });
  const tasks = [];
  for (let n = 0; n < runs; n++) tasks.push(await worker.next("task"));
  return { worker, tasks, queue };
}

function waitOf(reply: Awaited<ReturnType<StreamWorker["throttle"]>>): number {
  if (reply.case !== "ack") throw new Error(`expected an ack, got ${String(reply.case)}`);
  return Number(reply.value.waitMs);
}

describe("rate limits through the API", () => {
  it("sets, replaces and removes a key's rate limit", async () => {
    const key = `r-${randomUUID()}`;

    await limits().setRateLimit({ key, capacity: 500, refillPerSecond: 500 / 60 });
    await limits().setRateLimit({ key, capacity: 100, refillPerSecond: 1 });
    const [row] = await db.sql`
      SELECT capacity, refill_per_sec::float8 AS refill, tokens::float8 AS tokens
      FROM rate_buckets WHERE key = ${key}`;

    expect(row).toEqual({ capacity: 100, refill: 1, tokens: 100 });
    expect(await limits().deleteRateLimit({ key })).toMatchObject({ deleted: true });
    expect(await limits().deleteRateLimit({ key })).toMatchObject({ deleted: false });
  });

  it.each([
    ["a capacity of zero", { key: "r", capacity: 0, refillPerSecond: 1 }],
    ["a refill of zero", { key: "r", capacity: 1, refillPerSecond: 0 }],
    ["a negative refill", { key: "r", capacity: 1, refillPerSecond: -1 }],
    ["an empty key", { key: "", capacity: 1, refillPerSecond: 1 }],
  ])("rejects %s", async (_case, request) => {
    expect(await codeOf(limits().setRateLimit(request))).toBe(Code.InvalidArgument);
  });
});

describe("throttled steps", () => {
  it("lets a run with a token go on, and parks one without until its token is due", async () => {
    const key = `r-${randomUUID()}`;
    // One token, then one more every 400 ms.
    await limits().setRateLimit({ key, capacity: 1, refillPerSecond: 2.5 });
    const { worker, tasks } = await workerWithRuns(2);
    const [first, second] = tasks;
    if (first === undefined || second === undefined) throw new Error("two tasks expected");
    try {
      const go = await worker.throttle({
        taskId: first.taskId,
        attempt: first.attempt,
        seq: 0,
        key,
      });
      const park = await worker.throttle({
        taskId: second.taskId,
        attempt: second.attempt,
        seq: 0,
        key,
      });

      expect(waitOf(go)).toBe(0);
      expect(waitOf(park)).toBeGreaterThan(300);
      expect(waitOf(park)).toBeLessThanOrEqual(400);
      const rows = await db.sql<
        { runId: string; hasTask: boolean; leased: boolean; kind: string; status: string }[]
      >`
        SELECT r.id AS "runId", t.run_id IS NOT NULL AS "hasTask", t.lease_owner IS NOT NULL AS leased,
               s.kind, r.status
        FROM runs r JOIN steps s ON s.run_id = r.id AND s.seq = 0
        LEFT JOIN tasks t ON t.run_id = r.id
        WHERE r.id IN (${first.runId}, ${second.runId})`;
      const byRun = new Map(rows.map((row) => [row.runId, row]));
      // Both took their token as step 0; the first keeps its lease, the second sleeps.
      expect(byRun.get(first.runId)).toMatchObject({
        hasTask: true,
        leased: true,
        kind: "rate",
        status: "running",
      });
      expect(byRun.get(second.runId)).toMatchObject({
        hasTask: false,
        kind: "rate",
        status: "sleeping",
      });

      // Once the token is due the waker queues it again, its token already taken.
      await new Promise((resolve) => setTimeout(resolve, waitOf(park) + 50));
      await wakeDueWaits(db.sql, 1000);
      const [requeued] = await db.sql`SELECT 1 FROM tasks WHERE run_id = ${second.runId}`;
      expect(requeued).toBeDefined();
    } finally {
      await worker.disconnect();
    }
  });

  it("answers a resent throttle with go on, taking no second token", async () => {
    const key = `r-${randomUUID()}`;
    await limits().setRateLimit({ key, capacity: 1, refillPerSecond: 0.001 });
    const { worker, tasks } = await workerWithRuns(1);
    const [task] = tasks;
    if (task === undefined) throw new Error("a task expected");
    try {
      const request = { taskId: task.taskId, attempt: task.attempt, seq: 0, key };
      expect(waitOf(await worker.throttle(request))).toBe(0);
      expect(waitOf(await worker.throttle(request))).toBe(0);

      const [bucket] =
        await db.sql`SELECT round(tokens)::int AS tokens FROM rate_buckets WHERE key = ${key}`;
      expect(bucket).toEqual({ tokens: 0 });
    } finally {
      await worker.disconnect();
    }
  });

  it("does not limit a key with no rate limit", async () => {
    const { worker, tasks } = await workerWithRuns(1);
    const [task] = tasks;
    if (task === undefined) throw new Error("a task expected");
    try {
      const reply = await worker.throttle({
        taskId: task.taskId,
        attempt: task.attempt,
        seq: 0,
        key: `none-${randomUUID()}`,
      });
      expect(waitOf(reply)).toBe(0);
    } finally {
      await worker.disconnect();
    }
  });

  it("refuses a throttle from a worker that lost its lease, taking no token", async () => {
    const key = `r-${randomUUID()}`;
    await limits().setRateLimit({ key, capacity: 1, refillPerSecond: 0.001 });
    const { worker, tasks } = await workerWithRuns(1);
    const [task] = tasks;
    if (task === undefined) throw new Error("a task expected");
    try {
      const reply = await worker.throttle({
        taskId: task.taskId,
        attempt: task.attempt + 1,
        seq: 0,
        key,
      });

      expect(reply).toMatchObject({ case: "failure", value: { code: "LEASE_LOST" } });
      const [bucket] =
        await db.sql`SELECT round(tokens)::int AS tokens FROM rate_buckets WHERE key = ${key}`;
      expect(bucket).toEqual({ tokens: 1 });
    } finally {
      await worker.disconnect();
    }
  });

  it.each([
    ["a zero cost", { cost: 0 }],
    ["an empty key", { key: "" }],
  ])("rejects %s", async (_case, overrides) => {
    const { worker, tasks } = await workerWithRuns(1);
    const [task] = tasks;
    if (task === undefined) throw new Error("a task expected");
    try {
      const reply = await worker.throttle({
        taskId: task.taskId,
        attempt: task.attempt,
        seq: 0,
        key: "r",
        ...overrides,
      });
      expect(reply).toMatchObject({ case: "failure", value: { code: "INVALID_ARGUMENT" } });
    } finally {
      await worker.disconnect();
    }
  });
});
