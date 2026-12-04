import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runClient } from "../../engine/test/support/server.js";
import { waitFor } from "../../engine/test/support/wait.js";
import { NonRetryableError } from "../src/errors.js";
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
  engine = await TestEngine.start(db);
});

afterAll(async () => {
  await worker?.stop();
  await engine.stop();
  await db.drop();
});

describe("replaying a failed run from a step", () => {
  it("skips the steps before it, runs the rest with new idempotency keys, and finishes", async () => {
    let fixed = false;
    const fetches: number[] = [];
    const chargeKeys: string[] = [];
    const flow = workflow("billing", async (ctx) => {
      const amount = await ctx.step("fetch", () => {
        fetches.push(1);
        return 42;
      });
      await ctx.step("charge", () => {
        chargeKeys.push(ctx.idempotencyKey);
        if (!fixed) throw new NonRetryableError("card processor rejected the request");
        return amount;
      });
      return "paid";
    });
    worker = engine.worker({ workflows: [flow], queue: "billing-q" });
    const runId = await engine.trigger("billing", "billing-q", {});
    await waitFor(async () => (await runStatus(db, runId)).status === "failed", "the run to fail");

    // The bug is fixed and deployed; the failed run is replayed from the charge (seq 1).
    fixed = true;
    const replay = await runClient(engine.url).replayRun({ runId, fromSeq: 1 });
    await waitFor(
      async () => (await runStatus(db, replay.runId)).status === "succeeded",
      "the replay to succeed",
    );

    expect(replay.created).toBe(true);
    expect(fetches).toHaveLength(1);
    expect(chargeKeys).toHaveLength(2);
    expect(chargeKeys[0]).not.toBe(chargeKeys[1]);
    expect((await journal(db, replay.runId)).map((s) => [s.name, s.output])).toEqual([
      ["fetch", 42],
      ["charge", 42],
    ]);
    expect((await runStatus(db, runId)).status).toBe("failed");
    const detail = await runClient(engine.url).getRun({ runId: replay.runId });
    expect(detail.run).toMatchObject({ replayOf: runId, replayFrom: 1, queue: "billing-q" });
  });
});
