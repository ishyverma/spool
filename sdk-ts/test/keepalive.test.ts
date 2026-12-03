import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../../engine/test/support/wait.js";
import { workflow } from "../src/workflow.js";
import {
  createTestDatabase,
  memoryLogger,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "./support/engine.js";

/** Short, so a stream left silent would be closed several times over during the test. */
const IDLE_TIMEOUT_MS = 300;

let db: TestDatabase;
let engine: TestEngine;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db, { idleTimeoutMs: IDLE_TIMEOUT_MS });
});

afterAll(async () => {
  await engine.stop();
  await db.drop();
});

describe("an idle worker", () => {
  it("keeps one connection open past the engine's idle timeout, and still receives work", async () => {
    const queue = `q-${randomUUID()}`;
    const logger = memoryLogger();
    const echo = workflow("echo", (ctx, input: { n: number }) => ctx.step("echo", () => input.n));
    const worker = engine.worker({ workflows: [echo], queue, logger });
    try {
      await waitFor(
        () => logger.entries.some((e) => e.message === "connected to the engine"),
        "the worker to connect",
      );
      // No runs, so no leases: only the keep-alive heartbeat crosses the stream.
      const idleUntil = Date.now() + IDLE_TIMEOUT_MS * 4;
      await waitFor(() => Date.now() >= idleUntil, "the idle period to pass");

      const runId = await engine.trigger("echo", queue, { n: 7 });
      await waitFor(async () => (await runStatus(db, runId)).status === "succeeded", "the run");
    } finally {
      await worker.stop();
    }
    const connects = logger.entries.filter((e) => e.message === "connected to the engine");
    const drops = logger.entries.filter((e) => e.level === "warn");
    expect(drops).toEqual([]);
    expect(connects).toHaveLength(1);
  });
});
