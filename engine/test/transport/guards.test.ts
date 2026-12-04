import { randomUUID } from "node:crypto";
import http2 from "node:http2";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startQueueDepthMonitor, type QueueDepthMonitor } from "../../src/loops/queue-depth.js";
import { createMetrics } from "../../src/observability/metrics.js";
import { AdmissionControl } from "../../src/services/admission.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf, outcomeOf } from "../support/errors.js";
import { runClient, startTestServer, TEST_API_KEY } from "../support/server.js";

const RETRY_AFTER = 7;
const MAX_DEPTH = 3;

let db: TestDatabase;
let server: RunningServer;
let monitor: QueueDepthMonitor;
const errorLogs: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  const logger = pino({ level: "error" }, { write: (line: string) => errorLogs.push(line) });
  const admission = new AdmissionControl({
    maxQueueDepth: MAX_DEPTH,
    retryAfterSeconds: RETRY_AFTER,
  });
  // An hour between automatic refreshes: each test refreshes when it needs to.
  monitor = await startQueueDepthMonitor({
    sql: db.sql,
    admission,
    metrics: createMetrics(),
    intervalMs: 3_600_000,
    logger,
  });
  server = await startTestServer(db, { logger, admission });
});

afterEach(async () => {
  await db.sql`DELETE FROM tasks`;
  await monitor.refresh();
  errorLogs.length = 0;
});

afterAll(async () => {
  await server.close();
  await monitor.stop();
  await db.drop();
});

const input = create(ValueSchema, { kind: { case: "numberValue", value: 1 } });

async function runCount(tenantId: string): Promise<number> {
  const [row] = await db.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM runs WHERE tenant_id = ${tenantId}`;
  return row?.count ?? 0;
}

async function rawTrigger(headers: http2.OutgoingHttpHeaders) {
  const session = http2.connect(server.url);
  try {
    return await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
      const stream = session.request({
        ":method": "POST",
        ":path": "/spool.v1.RunService/TriggerRun",
        "content-type": "application/json",
        ...headers,
      });
      stream.on("response", (head) => {
        // Drain the body so the stream, and with it the session, can close.
        stream.resume();
        stream.on("end", () => {
          resolve(head);
        });
      });
      stream.on("error", reject);
      // The tenant fillQueue fills the queue with, so a full queue sheds it.
      stream.end(JSON.stringify({ tenantId: "filler", workflow: "w", input: 1 }));
    });
  } finally {
    session.close();
  }
}

describe("API key", () => {
  it("accepts the configured key", async () => {
    expect(
      await outcomeOf(runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", input })),
    ).toBe("ok");
  });

  it.each([
    ["no key", null],
    ["a wrong key of the same length", "x".repeat(TEST_API_KEY.length)],
    ["a prefix of the key", TEST_API_KEY.slice(0, -1)],
    ["the key plus a character", `${TEST_API_KEY}x`],
    ["an empty key", ""],
  ])("rejects %s as UNAUTHENTICATED and does nothing", async (_case, apiKey) => {
    const tenantId = `t-${randomUUID()}`;

    const code = await outcomeOf(
      runClient(server.url, { apiKey }).triggerRun({ tenantId, workflow: "w", input }),
    );

    expect(code).toBe(Code.Unauthenticated);
    expect(await runCount(tenantId)).toBe(0);
    expect(errorLogs).toEqual([]);
  });

  it.each([
    ["a lowercase scheme", `bearer ${TEST_API_KEY}`],
    ["Basic auth", `Basic ${TEST_API_KEY}`],
    ["the bare key", TEST_API_KEY],
  ])("rejects %s with HTTP 401", async (_case, authorization) => {
    const head = await rawTrigger({ authorization });

    expect(head[":status"]).toBe(401);
  });
});

describe("load shedding", () => {
  async function fillQueue(count: number): Promise<void> {
    await db.sql`
      INSERT INTO tasks (run_id, queue, tenant_id, workflow)
      SELECT gen_random_uuid(), 'default', 'filler', 'w' FROM generate_series(1, ${count})`;
    await monitor.refresh();
  }

  it("admits triggers while the queue is below its limit", async () => {
    await fillQueue(MAX_DEPTH - 1);

    expect(
      await outcomeOf(runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", input })),
    ).toBe("ok");
  });

  it("sheds the tenant holding a full queue with RESOURCE_EXHAUSTED and Retry-After", async () => {
    await fillQueue(MAX_DEPTH);
    const before = await runCount("filler");

    const error = await connectErrorOf(
      runClient(server.url).triggerRun({ tenantId: "filler", workflow: "w", input }),
    );

    expect(error.code).toBe(Code.ResourceExhausted);
    expect(error.metadata.get("retry-after")).toBe(String(RETRY_AFTER));
    expect(await runCount("filler")).toBe(before);
    expect(errorLogs).toEqual([]);
  });

  it("admits another tenant while one tenant holds the full queue (D102)", async () => {
    await fillQueue(MAX_DEPTH);
    const tenantId = `t-${randomUUID()}`;

    expect(
      await outcomeOf(runClient(server.url).triggerRun({ tenantId, workflow: "w", input })),
    ).toBe("ok");
    expect(await runCount(tenantId)).toBe(1);
  });

  it("answers plain HTTP clients with 429 and a Retry-After header", async () => {
    await fillQueue(MAX_DEPTH);

    const head = await rawTrigger({ authorization: `Bearer ${TEST_API_KEY}` });

    expect(head[":status"]).toBe(429);
    expect(head["retry-after"]).toBe(String(RETRY_AFTER));
  });

  it("admits again once the queue drains", async () => {
    await fillQueue(MAX_DEPTH);
    await db.sql`DELETE FROM tasks`;
    await monitor.refresh();

    expect(
      await outcomeOf(runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", input })),
    ).toBe("ok");
  });

  it("checks the key before shedding, so a full queue reveals nothing to strangers", async () => {
    await fillQueue(MAX_DEPTH);

    const head = await rawTrigger({});

    expect(head[":status"]).toBe(401);
  });
});
