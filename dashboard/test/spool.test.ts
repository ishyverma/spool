import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../../engine/src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { startTestServer, TEST_API_KEY, transport } from "../../engine/test/support/server.js";
import { StreamWorker } from "../../engine/test/support/stream-worker.js";
import {
  cancelRun,
  EngineError,
  getRun,
  listRuns,
  replayRun,
  type EngineConfig,
} from "../src/lib/spool.js";

let db: TestDatabase;
let server: RunningServer;
let config: EngineConfig;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db);
  config = { url: server.url, apiKey: TEST_API_KEY };
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

/** A run a worker took through one step, one failed attempt, and to its end. */
async function finishedRun(tenantId: string): Promise<string> {
  const queue = `q-${randomUUID()}`;
  const response = await fetch(`${server.url}/spool.v1.RunService/TriggerRun`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TEST_API_KEY}` },
    body: JSON.stringify({ tenantId, workflow: "w", queue, input: { n: 1 } }),
  });
  const { runId } = z.object({ runId: z.string() }).parse(await response.json());
  const worker = new StreamWorker(transport(server.url), {
    workerId: "w1",
    queue,
    workflows: ["w"],
    pull: 1,
  });
  try {
    const task = await worker.next("task");
    await worker.report({ ...task, seq: 0, name: "plan", output: { ok: true } });
    await worker.failStep({ ...task, seq: 1, name: "write", retryable: false });
  } finally {
    await worker.disconnect();
  }
  return runId;
}

describe("the dashboard's engine client", () => {
  it("reads runs and one run in full, in the shapes it checks them against", async () => {
    const tenantId = `t-${randomUUID()}`;
    const runId = await finishedRun(tenantId);

    const page = await listRuns(config, { tenantId, status: "failed" });
    const detail = await getRun(config, runId);

    expect(page.runs.map((r) => r.runId)).toEqual([runId]);
    expect(detail).toMatchObject({
      run: { runId, status: "failed" },
      input: { n: 1 },
      steps: [{ seq: 0, name: "plan", output: { ok: true } }],
      attempts: [{ seq: 1, failure: 1 }],
      error: { reason: "non_retryable" },
    });
    expect(detail.run.queue).toMatch(/^q-/);
  });

  it("replays a finished run and cancels the replay", async () => {
    const runId = await finishedRun(`t-${randomUUID()}`);

    const replay = await replayRun(config, runId, 1);
    const cancelled = await cancelRun(config, replay.runId);
    const detail = await getRun(config, replay.runId);

    expect(replay.created).toBe(true);
    expect(cancelled).toEqual({ cancelled: true, status: "cancelled" });
    expect(detail.run).toMatchObject({ replayOf: runId, replayFrom: 1, status: "cancelled" });
    expect(detail.steps.map((s) => s.name)).toEqual(["plan"]);
  });

  it("turns the engine's errors into EngineError with their Connect code", async () => {
    await expect(getRun(config, randomUUID())).rejects.toMatchObject({
      name: "EngineError",
      code: "not_found",
    });
    await expect(getRun({ ...config, apiKey: "wrong" }, randomUUID())).rejects.toBeInstanceOf(
      EngineError,
    );
  });
});
