import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { releaseExpiredLeases } from "../../engine/src/store/tasks.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { createTestDatabase, runStatus, TestEngine, type TestDatabase } from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
const workers: Worker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db, {
    llmPrices: new Map([["claude-haiku-5-5", { input: 1, output: 5 }]]),
  });
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await engine.stop();
  await db.drop();
});

describe("ctx.llm end to end", () => {
  it("records each model call once with its usage and cost, and never repeats one on replay", async () => {
    const queue = `q-${randomUUID()}`;
    let calls = 0;
    let crash = true;
    const agent = workflow("agent", async (ctx) => {
      const draft = await ctx.llm("draft", () => {
        calls += 1;
        return {
          output: "a draft",
          model: "claude-haiku-5-5",
          inputTokens: 2000,
          outputTokens: 400,
        };
      });
      await ctx.step("crash once", () => {
        if (crash) {
          crash = false;
          throw new Error("worker trouble");
        }
        return null;
      });
      return ctx.llm("polish", () => ({
        output: `${draft}, polished`,
        model: "unpriced-local-model",
        inputTokens: 500,
        outputTokens: 100,
      }));
    });
    workers.push(engine.worker({ workflows: [agent], queue }));
    const runId = await engine.trigger("agent", queue, {});

    // The failed step sends the run back to the queue after a backoff; then it replays.
    await waitFor(async () => {
      await releaseExpiredLeases(db.sql, 1000);
      return (await runStatus(db, runId)).status === "succeeded";
    }, "the run to succeed");

    expect((await runStatus(db, runId)).output).toBe("a draft, polished");
    expect(calls).toBe(1);
    const steps = await db.sql<
      {
        name: string;
        kind: string;
        model: string | null;
        tokensIn: number | null;
        costUsd: string | null;
      }[]
    >`
      SELECT name, kind, model, tokens_in AS "tokensIn", cost_usd::text AS "costUsd"
      FROM steps WHERE run_id = ${runId} ORDER BY seq`;
    expect(steps).toEqual([
      {
        name: "draft",
        kind: "llm",
        model: "claude-haiku-5-5",
        tokensIn: 2000,
        costUsd: "0.004000",
      },
      { name: "crash once", kind: "run", model: null, tokensIn: null, costUsd: null },
      { name: "polish", kind: "llm", model: "unpriced-local-model", tokensIn: 500, costUsd: null },
    ]);
  });
});
