import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMetrics } from "../../engine/src/observability/metrics.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { createTestDatabase, runStatus, TestEngine, type TestDatabase } from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
const metrics = createMetrics();
let worker: Worker | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db, { metrics });
});

afterAll(async () => {
  await worker?.stop();
  await engine.stop();
  await db.drop();
});

/** One sample's value from Prometheus text, or undefined when the series is absent. */
function sample(text: string, series: string): number | undefined {
  const line = text.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

describe("GET /metrics", () => {
  it("serves the PRD's metrics without the API key, counting a run's steps and retry", async () => {
    let tries = 0;
    const flaky = workflow("metered", async (ctx, input: { secret: string }) => {
      await ctx.step("fetch", () => {
        tries++;
        if (tries === 1) throw new Error("provider returned 429");
        return input.secret.length;
      });
      return ctx.step("summarise", () => "done");
    });
    worker = engine.worker({ workflows: [flaky], queue: "metered-q" });
    const runId = await engine.trigger("metered", "metered-q", { secret: "tenant-payload" });
    await waitFor(async () => (await runStatus(db, runId)).status === "succeeded", "the run");

    const response = await fetch(`${engine.url}/metrics`);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    // Each recorded step once, by workflow and step; the failed try is not a recorded step.
    expect(sample(text, 'spool_step_duration_seconds_count{workflow="metered",step="fetch"}')).toBe(
      1,
    );
    expect(
      sample(text, 'spool_step_duration_seconds_count{workflow="metered",step="summarise"}'),
    ).toBe(1);
    expect(sample(text, 'spool_retries_total{reason="step_error"}')).toBe(1);
    // The first claim and the claim after the retry each start the run once.
    expect(sample(text, 'spool_schedule_lag_seconds_count{queue="metered-q"}')).toBe(2);
    expect(sample(text, "spool_claim_duration_seconds_count")).toBeGreaterThanOrEqual(2);
    expect(text).toContain("# TYPE spool_queue_depth gauge");
    expect(text).toContain("# TYPE spool_fenced_completions_total counter");
    // Labels are queues, workflows and steps: never tenants or payloads.
    expect(text).not.toContain("tenant-payload");
    expect(text).not.toMatch(/tenant(_id)?="/);
  });

  it("leaves every other path to the API, which still wants the key", async () => {
    const post = await fetch(`${engine.url}/metrics`, { method: "POST" });
    const api = await fetch(`${engine.url}/spool.v1.RunService/TriggerRun`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(post.status).not.toBe(200);
    expect(api.status).toBe(401);
  });
});
