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
  // A minute between polls: a run that starts quickly was started by a wake-up.
  server = await startTestServer(db, { pollIntervalMs: 60_000 });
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

describe("concurrency limits through the API", () => {
  it("sets, replaces and removes a key's limit", async () => {
    const key = `k-${randomUUID()}`;

    await limits().setConcurrencyLimit({ key, maxRunning: 2 });
    await limits().setConcurrencyLimit({ key, maxRunning: 5 });
    const [row] = await db.sql`SELECT max_running FROM concurrency_slots WHERE key = ${key}`;

    expect(row).toEqual({ max_running: 5 });
    expect(await limits().deleteConcurrencyLimit({ key })).toMatchObject({ deleted: true });
    expect(await limits().deleteConcurrencyLimit({ key })).toMatchObject({ deleted: false });
  });

  it.each([
    ["a limit of zero", { key: "k", maxRunning: 0 }],
    ["an empty key", { key: "", maxRunning: 1 }],
    ["a limit above the cap", { key: "k", maxRunning: 1_000_001 }],
  ])("rejects %s", async (_case, request) => {
    expect(await codeOf(limits().setConcurrencyLimit(request))).toBe(Code.InvalidArgument);
  });

  it("needs the API key", async () => {
    const stranger = createClient(LimitsService, transport(server.url, { apiKey: null }));

    expect(await codeOf(stranger.setConcurrencyLimit({ key: "k", maxRunning: 1 }))).toBe(
      Code.Unauthenticated,
    );
  });

  it("keeps a run's concurrency key on the run and its task, and rejects an empty one", async () => {
    const key = `k-${randomUUID()}`;
    const { runId } = await runClient(server.url).triggerRun({
      tenantId: "t",
      workflow: "w",
      queue: `q-${randomUUID()}`,
      input: json(1),
      concurrencyKey: key,
    });

    const [row] = await db.sql`
      SELECT r.concurrency_key AS run, t.concurrency_key AS task
      FROM runs r JOIN tasks t ON t.run_id = r.id WHERE r.id = ${runId}`;
    expect(row).toEqual({ run: key, task: key });
    expect(
      await codeOf(
        runClient(server.url).triggerRun({
          tenantId: "t",
          workflow: "w",
          input: json(1),
          concurrencyKey: "",
        }),
      ),
    ).toBe(Code.InvalidArgument);
  });

  it("hands a worker only as many runs of a key as its limit, and the next one as soon as one ends", async () => {
    const key = `k-${randomUUID()}`;
    const queue = `q-${randomUUID()}`;
    await limits().setConcurrencyLimit({ key, maxRunning: 1 });
    const triggered: string[] = [];
    for (let n = 0; n < 3; n++) {
      const { runId } = await runClient(server.url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input: json(n),
        concurrencyKey: key,
      });
      triggered.push(runId);
    }
    // Ten free slots: only the limit holds the worker to one run at a time.
    const worker = new StreamWorker(transport(server.url), {
      workerId: `w-${randomUUID()}`,
      queue,
      pull: 10,
    });
    try {
      const first = await worker.next("task");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(worker.tasks()).toHaveLength(1);

      const finished = performance.now();
      await worker.complete({ taskId: first.taskId, attempt: first.attempt, output: null });
      const second = await worker.next("task", () => true, 5000);

      // Well inside the minute-long poll: the finished run's freed slot woke the stream.
      expect(performance.now() - finished).toBeLessThan(2000);
      expect(new Set([first.runId, second.runId]).size).toBe(2);
      expect(triggered).toContain(second.runId);
      expect(worker.tasks()).toHaveLength(2);
    } finally {
      await worker.disconnect();
    }
  });

  it("gives a run that wakes from a sleep or an event its concurrency key again", async () => {
    const key = `k-${randomUUID()}`;
    const queue = `q-${randomUUID()}`;
    const trigger = async () =>
      (
        await runClient(server.url).triggerRun({
          tenantId: "t",
          workflow: "w",
          queue,
          input: json(1),
          concurrencyKey: key,
        })
      ).runId;
    const sleeper = await trigger();
    const waiter = await trigger();
    const worker = new StreamWorker(transport(server.url), {
      workerId: `w-${randomUUID()}`,
      queue,
      pull: 2,
    });
    try {
      const [a, b] = [await worker.next("task"), await worker.next("task")];
      const bySleeper = a.runId === sleeper ? [a, b] : [b, a];
      const [sleeping, waiting] = bySleeper;
      if (sleeping === undefined || waiting === undefined) throw new Error("two tasks expected");
      await worker.sleep({
        taskId: sleeping.taskId,
        attempt: sleeping.attempt,
        seq: 0,
        durationMs: 1n,
      });
      await worker.waitForEvent({
        taskId: waiting.taskId,
        attempt: waiting.attempt,
        seq: 0,
        eventName: `e-${key}`,
        match: {},
        timeoutMs: 60_000n,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      await wakeDueWaits(db.sql, 1000);
      await runClient(server.url).sendEvent({ tenantId: "t", name: `e-${key}`, payload: {} });

      const rows = await db.sql<{ runId: string; key: string | null }[]>`
        SELECT run_id AS "runId", concurrency_key AS key FROM tasks
        WHERE run_id IN (${sleeper}, ${waiter}) ORDER BY run_id`;
      expect(rows.map((row) => row.key)).toEqual([key, key]);
      expect(rows).toHaveLength(2);
    } finally {
      await worker.disconnect();
    }
  });
});
