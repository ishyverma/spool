import { randomUUID } from "node:crypto";
import { Code } from "@connectrpc/connect";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf } from "../support/errors.js";
import { runClient, startTestServer, TEST_API_KEY, transport } from "../support/server.js";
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

/** A RunService call as plain HTTP/1.1 JSON, the way a dashboard or curl makes it. */
async function call(method: string, body: object): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${server.url}/spool.v1.RunService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TEST_API_KEY}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

const input = fromJson(ValueSchema, { topic: "queues" });

describe("RunService.GetRun", () => {
  it("shows a run's journal, its failed attempt and its backoff, as the worker left them", async () => {
    const tenantId = `t-${randomUUID()}`;
    const queue = `q-${randomUUID()}`;
    const { runId } = await runClient(server.url).triggerRun({
      tenantId,
      workflow: "research",
      queue,
      input,
    });
    const worker = new StreamWorker(transport(server.url), {
      workerId: "w1",
      queue,
      workflows: ["research"],
      pull: 1,
    });
    try {
      const task = await worker.next("task");
      await worker.report({ ...task, seq: 0, name: "plan", output: { queries: 2 } });
      await worker.failStep({
        ...task,
        seq: 1,
        name: "search",
        error: { type: "RateLimitError", message: "429" },
      });
    } finally {
      await worker.disconnect();
    }

    const { status, json } = await call("GetRun", { runId });

    expect(status).toBe(200);
    expect(json).toMatchObject({
      run: { runId, tenantId, workflow: "research", status: "running" },
      input: { topic: "queues" },
      steps: [{ seq: 0, name: "plan", kind: "run", output: { queries: 2 }, attempts: 1 }],
      attempts: [
        {
          seq: 1,
          failure: 1,
          error: { type: "RateLimitError", message: "429" },
        },
      ],
      // The failure released the lease and put the run back in the queue after a backoff.
      task: { queue, attempt: 1, stepFailures: 1 },
    });
    expect(json).not.toHaveProperty("task.leaseExpiresAt");
    expect(json).not.toHaveProperty("output");
    expect(json).toHaveProperty("steps.0.startedAt", expect.stringMatching(/Z$/));
  });

  it("answers NOT_FOUND for an unknown run and INVALID_ARGUMENT for a malformed id", async () => {
    const client = runClient(server.url);
    const missing = await connectErrorOf(client.getRun({ runId: randomUUID() }));
    const malformed = await connectErrorOf(client.getRun({ runId: "not-a-uuid" }));

    expect(missing.code).toBe(Code.NotFound);
    expect(malformed.code).toBe(Code.InvalidArgument);
  });
});

describe("RunService.ListRuns", () => {
  it("pages a tenant's runs newest first with next_page_token", async () => {
    const tenantId = `t-${randomUUID()}`;
    const client = runClient(server.url);
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) {
      ids.push((await client.triggerRun({ tenantId, workflow: "w", input })).runId);
    }

    const first = await call("ListRuns", { tenantId, pageSize: 3 });
    const token = (first.json as { nextPageToken?: string }).nextPageToken;
    const second = await call("ListRuns", { tenantId, pageSize: 3, pageToken: token });
    const listed = [first, second].flatMap(
      (page) => (page.json as { runs: { runId: string; status: string }[] }).runs,
    );

    expect(listed.map((r) => r.runId)).toEqual(ids.toReversed());
    expect(listed.every((r) => r.status === "queued")).toBe(true);
    expect(second.json).not.toHaveProperty("nextPageToken");
  });

  it.each([
    ["an unknown status", { status: "paused" }],
    ["a page size over 200", { pageSize: 201 }],
    ["a page token that is not a run id", { pageToken: "abc" }],
  ])("refuses %s", async (_case, request) => {
    const error = await connectErrorOf(runClient(server.url).listRuns(request));
    expect(error.code).toBe(Code.InvalidArgument);
  });
});

describe("RunService.CancelRun", () => {
  it("cancels over HTTP JSON, then reports the run as cancelled and already so", async () => {
    const { runId } = await runClient(server.url).triggerRun({
      tenantId: `t-${randomUUID()}`,
      workflow: "w",
      input,
    });

    const first = await call("CancelRun", { runId });
    const again = await call("CancelRun", { runId });
    const run = await call("GetRun", { runId });

    expect(first).toEqual({ status: 200, json: { cancelled: true, status: "cancelled" } });
    expect(again).toEqual({ status: 200, json: { cancelled: false, status: "cancelled" } });
    expect(run.json).toMatchObject({ run: { status: "cancelled" } });
    expect(run.json).not.toHaveProperty("task");
  });

  it("answers NOT_FOUND for an unknown run", async () => {
    const error = await connectErrorOf(runClient(server.url).cancelRun({ runId: randomUUID() }));
    expect(error.code).toBe(Code.NotFound);
  });
});

describe("RunService.ReplayRun", () => {
  it("answers FAILED_PRECONDITION for a run still in progress, and INVALID_ARGUMENT for a negative step", async () => {
    const client = runClient(server.url);
    const { runId } = await client.triggerRun({
      tenantId: `t-${randomUUID()}`,
      workflow: "w",
      input,
    });

    const inProgress = await connectErrorOf(client.replayRun({ runId, fromSeq: 0 }));
    const negative = await connectErrorOf(client.replayRun({ runId, fromSeq: -1 }));

    expect(inProgress.code).toBe(Code.FailedPrecondition);
    expect(inProgress.metadata.get("spool-error-code")).toBe("RUN_NOT_FINISHED");
    expect(negative.code).toBe(Code.InvalidArgument);
  });
});
