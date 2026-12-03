import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { triggerRun } from "../../src/services/trigger-run.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import type { RunningServer } from "../../src/transport/server.js";
import { startTestServer, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";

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

async function trigger(queue: string, tenantId: string): Promise<string> {
  const { runId } = await triggerRun(db.sql, {
    tenantId,
    workflow: "w",
    queue,
    input: null,
    idempotencyKey: undefined,
  });
  return runId;
}

describe("fair scheduling across tenants", () => {
  it("starts a small tenant's run next, not after a noisy tenant's backlog", async () => {
    const queue = `q-${randomUUID()}`;
    // First in tenant order and queued first: plain queue order would run all of it first.
    for (let n = 0; n < 300; n++) await trigger(queue, "a-noisy");
    // One slot: the worker asks for its next task only when it has finished the last.
    const worker = new StreamWorker(transport(server.url), {
      workerId: `w-${randomUUID()}`,
      queue,
      pull: 1,
    });
    try {
      const runNext = async () => {
        const task = await worker.next("task");
        await worker.complete({ taskId: task.taskId, attempt: task.attempt, output: null });
        worker.pull(1);
        return task;
      };
      for (let n = 0; n < 5; n++) expect((await runNext()).tenantId).toBe("a-noisy");

      const small = await trigger(queue, "b-small");
      const before: string[] = [];
      for (;;) {
        const task = await runNext();
        if (task.runId === small) break;
        before.push(task.tenantId);
      }

      // At most the task already claimed when the small run arrived came first.
      expect(before.length).toBeLessThanOrEqual(2);
      const [left] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM tasks WHERE queue = ${queue}`;
      expect(left?.count).toBeGreaterThan(280);
    } finally {
      await worker.disconnect();
    }
  });
});
