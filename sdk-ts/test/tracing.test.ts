import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createRunTracer,
  rootSpanIdOf,
  traceIdOf,
} from "../../engine/src/observability/tracing.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { createTestDatabase, runStatus, TestEngine, type TestDatabase } from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
let worker: Worker | undefined;
const exporter = new InMemorySpanExporter();
const tracer = createRunTracer(exporter, { immediate: true });

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db, { tracer });
});

afterAll(async () => {
  await worker?.stop();
  await engine.stop();
  await tracer.shutdown();
  await db.drop();
});

describe("run traces from a real worker", () => {
  it("writes one trace per run: a root, each recorded step, and the failed attempt", async () => {
    let tries = 0;
    const traced = workflow("traced", async (ctx) => {
      await ctx.step("fetch", () => {
        tries++;
        if (tries === 1) throw new Error("provider returned 429");
        return 1;
      });
      return ctx.step("summarise", () => "done");
    });
    worker = engine.worker({ workflows: [traced], queue: "traced-q" });
    const runId = await engine.trigger("traced", "traced-q", {});
    await waitFor(async () => (await runStatus(db, runId)).status === "succeeded", "the run");
    // The root is written after the completion commits, just after the run reads succeeded.
    await waitFor(
      () => exporter.getFinishedSpans().some((s) => s.name === "run traced"),
      "the run's root span",
    );

    const spans = exporter
      .getFinishedSpans()
      .filter((s) => s.spanContext().traceId === traceIdOf(runId));
    expect(spans.map((s) => s.name).toSorted()).toEqual([
      "run traced",
      "step fetch",
      "step fetch",
      "step summarise",
    ]);
    for (const span of spans.filter((s) => s.name !== "run traced")) {
      expect(span.parentSpanContext?.spanId).toBe(rootSpanIdOf(runId));
    }
    const fetches = spans.filter((s) => s.name === "step fetch");
    expect(fetches.map((s) => s.status.code).toSorted()).toEqual(
      [SpanStatusCode.UNSET, SpanStatusCode.ERROR].toSorted(),
    );
    expect(fetches.find((s) => s.status.code === SpanStatusCode.ERROR)?.attributes).toMatchObject({
      "spool.step.outcome": "retry",
      "spool.step.failure": 1,
    });
    expect(spans.find((s) => s.name === "run traced")?.attributes).toMatchObject({
      "spool.run.status": "succeeded",
      "spool.tenant_id": "t",
    });
  });
});
