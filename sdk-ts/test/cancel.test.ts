import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runClient } from "../../engine/test/support/server.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import {
  createTestDatabase,
  journal,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
let worker: Worker | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  // A short lease, so heartbeats, which tell the worker about the cancel, come often.
  engine = await TestEngine.start(db, { leaseMs: 900 });
});

afterAll(async () => {
  await worker?.stop();
  await engine.stop();
  await db.drop();
});

describe("cancelling a run a worker is running", () => {
  it("aborts the step in progress through ctx.signal and records nothing after it", async () => {
    let started = false;
    let aborted = false;
    let reachedNext = false;
    const slow = workflow("slow", async (ctx) => {
      await ctx.step("first", () => 1);
      await ctx.step("long", async () => {
        started = true;
        // Work that honours the signal, as a model call or a fetch given it would.
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        });
        return 2;
      });
      reachedNext = true;
      return ctx.step("after", () => 3);
    });
    worker = engine.worker({ workflows: [slow], queue: "cancel-q" });
    const runId = await engine.trigger("slow", "cancel-q", {});
    await waitFor(() => started, "the long step to start");

    const reply = await runClient(engine.url).cancelRun({ runId });
    await waitFor(() => aborted, "the worker to abort the step");

    expect(reply).toMatchObject({ cancelled: true, status: "cancelled" });
    expect((await runStatus(db, runId)).status).toBe("cancelled");
    expect((await journal(db, runId)).map((s) => s.name)).toEqual(["first"]);
    expect(reachedNext).toBe(false);
  });
});
