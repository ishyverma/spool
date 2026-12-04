import { SpanStatusCode, type HrTime } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import {
  createdAtOf,
  createRunTracer,
  rootSpanIdOf,
  traceIdOf,
} from "../../src/observability/tracing.js";

/** A UUIDv7 made at 2026-12-04T08:00:00.000Z, as the database's uuidv7() makes them. */
const CREATED = Date.UTC(2026, 11, 4, 8, 0, 0);
const RUN = `${CREATED.toString(16)
  .padStart(12, "0")
  .replace(/^(.{8})(.{4})$/, "$1-$2")}-7abc-8def-0123456789ab`;
const NOW = CREATED + 60_000;

function tracer(exporter: InMemorySpanExporter, now = () => NOW) {
  return createRunTracer(exporter, { immediate: true, now });
}

const ms = ([seconds, nanos]: HrTime) => seconds * 1000 + nanos / 1e6;
const byName = (spans: ReadableSpan[], name: string) => {
  const span = spans.find((s) => s.name === name);
  if (span === undefined) throw new Error(`no span ${name} in ${spans.map((s) => s.name).join()}`);
  return span;
};

describe("run traces", () => {
  it("reads a UUIDv7's creation time, and nothing from other versions", () => {
    expect(createdAtOf(RUN)).toBe(CREATED);
    expect(createdAtOf("0f8fad5b-d9cb-469f-a165-70867728950e")).toBeUndefined();
    expect(traceIdOf(RUN)).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpanIdOf(RUN)).toMatch(/^[0-9a-f]{16}$/);
    expect(rootSpanIdOf(RUN)).toBe(rootSpanIdOf(RUN));
  });

  it("puts a run's steps under one root span in a trace named by the run id", async () => {
    const exporter = new InMemorySpanExporter();
    const t = tracer(exporter);
    t.stepRecorded({
      runId: RUN,
      tenantId: "acme",
      workflow: "research",
      seq: 0,
      name: "plan",
      durationMs: 1500,
      llm: { model: "m", inputTokens: 10, outputTokens: 20, costUsd: 0.5 },
    });
    t.runEnded({ runId: RUN, workflow: "research", tenantId: "acme", status: "succeeded" });
    const spans = exporter.getFinishedSpans();
    await t.shutdown();

    const root = byName(spans, "run research");
    const step = byName(spans, "step plan");
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(new Set([traceIdOf(RUN)]));
    expect(root.spanContext().spanId).toBe(rootSpanIdOf(RUN));
    expect(root.parentSpanContext).toBeUndefined();
    expect(step.parentSpanContext?.spanId).toBe(rootSpanIdOf(RUN));
    // The root spans the run's life, from the time in its id; a step ends at its commit.
    expect(ms(root.startTime)).toBe(CREATED);
    expect(ms(root.endTime)).toBe(NOW);
    expect(ms(step.startTime)).toBe(NOW - 1500);
    expect(ms(step.endTime)).toBe(NOW);
    expect(step.attributes).toMatchObject({
      "spool.step.seq": 0,
      "spool.step.kind": "llm",
      "gen_ai.request.model": "m",
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 20,
      "spool.llm.cost_usd": 0.5,
    });
    expect(root.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it("joins spans from separate engine processes into the same trace and parent", async () => {
    const first = new InMemorySpanExporter();
    const second = new InMemorySpanExporter();
    const a = tracer(first);
    const b = tracer(second);
    a.stepRecorded({ runId: RUN, tenantId: "t", workflow: "w", seq: 0, name: "s0", durationMs: 1 });
    b.runEnded({ runId: RUN, workflow: "w", status: "succeeded" });
    const step = byName(first.getFinishedSpans(), "step s0");
    const root = byName(second.getFinishedSpans(), "run w");
    await Promise.all([a.shutdown(), b.shutdown()]);

    expect(step.spanContext().traceId).toBe(root.spanContext().traceId);
    expect(step.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
  });

  it("marks a failed attempt and a failed run as errors, with the exception", async () => {
    const exporter = new InMemorySpanExporter();
    const t = tracer(exporter);
    t.stepFailed({
      runId: RUN,
      tenantId: "t",
      workflow: "w",
      seq: 2,
      name: "charge",
      durationMs: 30,
      failure: 3,
      error: { type: "RateLimitError", message: "429 from provider" },
      outcome: "run_failed",
    });
    t.runEnded({ runId: RUN, status: "failed", reason: "attempts_exhausted" });
    const spans = exporter.getFinishedSpans();
    await t.shutdown();

    const attempt = byName(spans, "step charge");
    expect(attempt.status).toEqual({ code: SpanStatusCode.ERROR, message: "RateLimitError" });
    expect(attempt.events).toEqual([
      expect.objectContaining({
        name: "exception",
        attributes: {
          "exception.type": "RateLimitError",
          "exception.message": "429 from provider",
        },
      }),
    ]);
    expect(attempt.attributes).toMatchObject({ "spool.step.failure": 3 });
    // A run the reaper failed has no workflow: the root is named for the run alone.
    const root = byName(spans, "run");
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes).toMatchObject({ "spool.run.reason": "attempts_exhausted" });
  });

  it("gives spans that are not a run's root random ids", async () => {
    const exporter = new InMemorySpanExporter();
    const t = tracer(exporter);
    t.runEnded({ runId: RUN, status: "succeeded" });
    t.stepRecorded({
      runId: RUN,
      tenantId: "t",
      workflow: "w",
      seq: 0,
      name: "after",
      durationMs: 1,
    });
    const step = byName(exporter.getFinishedSpans(), "step after");
    await t.shutdown();
    expect(step.spanContext().spanId).not.toBe(rootSpanIdOf(RUN));
  });
});
