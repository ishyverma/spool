import { randomUUID } from "node:crypto";
import { Code } from "@connectrpc/connect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf } from "../support/errors.js";
import { runClient, startTestServer, TEST_API_KEY, transport } from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";

let db: TestDatabase;
let server: RunningServer;
const open: StreamWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db);
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.disconnect()));
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

/** A run of its own tenant, claimed by a raw stream worker. */
async function claimedRun() {
  const tenantId = `t-${randomUUID()}`;
  const queue = `q-${randomUUID()}`;
  const { runId } = await runClient(server.url).triggerRun({
    tenantId,
    workflow: "w",
    queue,
    input: json({}),
  });
  const worker = new StreamWorker(transport(server.url), { workerId: "w-1", queue, pull: 1 });
  open.push(worker);
  const task = await worker.next("task");
  return { tenantId, queue, runId, worker, task };
}

/** SendEvent as a webhook sender would: plain HTTP/1.1 and JSON. */
async function postEvent(body: unknown, apiKey: string = TEST_API_KEY) {
  const response = await fetch(`${server.url}/spool.v1.RunService/SendEvent`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("waiting for an event over the API", () => {
  it("parks a run from the stream and resumes it with an event posted as plain JSON", async () => {
    const { tenantId, runId, worker, task } = await claimedRun();

    const reply = await worker.waitForEvent({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      eventName: "approval",
      match: { runId },
      timeoutMs: 3_600_000n,
    });
    expect(reply).toMatchObject({ case: "ack", value: { recorded: true } });

    const posted = await postEvent({
      tenantId,
      name: "approval",
      payload: { runId, approved: true },
    });
    expect(posted.status).toBe(200);
    expect(posted.body).toMatchObject({ resumed: 1 });
    expect(typeof posted.body.eventId).toBe("string");

    worker.pull(1);
    const resumed = await worker.next("task");
    expect(resumed.runId).toBe(runId);
    expect(resumed.journal[0]?.name).toBe("(wait:approval)");
  });

  it("answers an event nobody waits for with resumed 0", async () => {
    const posted = await postEvent({ tenantId: "nobody", name: "approval", payload: {} });
    expect(posted).toMatchObject({ status: 200, body: { resumed: 0 } });
  });

  it("requires the API key", async () => {
    const posted = await postEvent({ tenantId: "t", name: "e", payload: {} }, "x".repeat(40));
    expect(posted.status).toBe(401);
  });

  it.each([
    ["no payload", { tenantId: "t", name: "e" }],
    ["a payload that is a string", { tenantId: "t", name: "e", payload: "yes" }],
    ["a payload that is an array", { tenantId: "t", name: "e", payload: [1] }],
    ["an empty name", { tenantId: "t", name: "", payload: {} }],
    ["an empty tenant", { tenantId: "", name: "e", payload: {} }],
    ["a payload over 256 KiB", { tenantId: "t", name: "e", payload: { a: "x".repeat(262_144) } }],
  ])("rejects an event with %s as INVALID_ARGUMENT", async (_case, body) => {
    const posted = await postEvent(body);
    expect(posted.status).toBe(400);
    expect(posted.body).toMatchObject({ code: "invalid_argument" });
  });

  it("rejects an event without a payload from a generated client too", async () => {
    // The payload is a Struct, so a typed client can only send an object or nothing: a bare
    // string or array cannot reach the engine this way, and a missing one is refused.
    const error = await connectErrorOf(
      runClient(server.url).sendEvent({ tenantId: "t", name: "e" }),
    );
    expect(error.code).toBe(Code.InvalidArgument);
  });

  it.each([
    ["a negative timeout", { timeoutMs: -1n }],
    ["a timeout over 365 days", { timeoutMs: 31_536_000_001n }],
    ["an empty event name", { eventName: "", name: "(wait:)" }],
    ["a match over 16 KiB", { match: { a: "x".repeat(16_384) } }],
  ])("answers a wait with %s with INVALID_ARGUMENT and keeps the lease", async (_case, bad) => {
    const { runId, worker, task } = await claimedRun();

    const reply = await worker.waitForEvent({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      eventName: "approval",
      match: { runId },
      timeoutMs: 1000n,
      ...bad,
    });

    expect(reply).toMatchObject({
      case: "failure",
      value: { code: "INVALID_ARGUMENT", retryable: false },
    });
    const [row] = await db.sql<{ owner: string | null }[]>`
      SELECT lease_owner AS owner FROM tasks WHERE run_id = ${runId}`;
    expect(row?.owner).toBe("w-1");
  });
});
