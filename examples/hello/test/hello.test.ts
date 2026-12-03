import { randomUUID } from "node:crypto";
import { Worker } from "@spool/sdk";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWaker, type Waker } from "../../../engine/src/loops/waker.js";
import { createMetrics } from "../../../engine/src/observability/metrics.js";
import { transport } from "../../../engine/test/support/server.js";
import { waitFor } from "../../../engine/test/support/wait.js";
import {
  createTestDatabase,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "../../../sdk-ts/test/support/engine.js";
import { hello } from "../src/hello.js";

let db: TestDatabase;
let engine: TestEngine;
let waker: Waker;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db);
  waker = startWaker({
    sql: db.sql,
    intervalMs: 50,
    metrics: createMetrics(),
    logger: pino({ level: "silent" }),
  });
});

afterAll(async () => {
  await waker.stop();
  await engine.stop();
  await db.drop();
});

function startWorker(queue: string): Worker {
  const worker = new Worker({
    transport: transport(engine.url),
    workflows: [hello],
    queue,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  worker.start();
  return worker;
}

describe("the quickstart workflow", () => {
  it("finishes after its worker is stopped mid-sleep and started again", async () => {
    const queue = `q-${randomUUID()}`;
    const first = startWorker(queue);
    const runId = await engine.trigger("hello", queue, { name: "Ada" });
    await waitFor(
      async () => (await runStatus(db, runId)).status === "sleeping",
      "the run to sleep",
    );
    await first.stop();

    const second = startWorker(queue);
    try {
      await waitFor(
        async () => (await runStatus(db, runId)).status === "succeeded",
        "the run to finish",
        15_000,
      );
    } finally {
      await second.stop();
    }
    expect((await runStatus(db, runId)).output).toBe("Hello, Ada! Goodbye after a durable nap.");
  });
});
