import { createHash } from "node:crypto";
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  RandomIdGenerator,
  SimpleSpanProcessor,
  TracerProvider,
  type IdGenerator,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";

/**
 * Runs and steps as OpenTelemetry traces: one trace per run, one span per step attempt
 * (PRD "Observability"). Spans are written from what the engine records, after each
 * commit, so workers need no tracing of their own and a rolled-back report leaves no span.
 *
 * A run's trace id is its run id, and its root span id is derived from it (D108): every
 * engine process, attempt and worker writes into the same trace without passing a context
 * along, and a step recorded hours before its run ends still has its parent.
 */
export interface RunTracer {
  /** A step recorded in the journal, after its commit. */
  stepRecorded(step: TracedStep): void;
  /** A step attempt that threw, after its failure was recorded. */
  stepFailed(failure: TracedFailure): void;
  /** The run reached a terminal status: its root span, from its creation to now. */
  runEnded(run: TracedRun): void;
  /** Exports what is buffered and stops. */
  shutdown(): Promise<void>;
}

export interface TracedStep {
  readonly runId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly seq: number;
  readonly name: string;
  /** As the worker measured it; the span ends at the commit. */
  readonly durationMs: number;
  readonly llm?: {
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** Undefined when the model has no configured price. */
    readonly costUsd?: number | undefined;
  };
}

export interface TracedFailure {
  readonly runId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly seq: number;
  readonly name: string;
  readonly durationMs: number;
  /** Which failure of this step this was, from 1. */
  readonly failure: number;
  readonly error: { readonly type: string; readonly message: string };
  /** What happens next: the step runs again, or the run fails. */
  readonly outcome: "retry" | "run_failed";
}

export interface TracedRun {
  readonly runId: string;
  /** Unknown for a run failed by the reaper, which sees only ids. */
  readonly workflow?: string;
  readonly tenantId?: string;
  readonly status: "succeeded" | "failed" | "cancelled";
  /** Why a run failed: non_retryable, attempts_exhausted or lease_expired. */
  readonly reason?: string;
}

/** Tracing switched off: every call does nothing. */
export const noTracing: RunTracer = {
  stepRecorded: () => undefined,
  stepFailed: () => undefined,
  runEnded: () => undefined,
  shutdown: () => Promise.resolve(),
};

/** A run's trace id: its UUID's 32 hex digits. */
export function traceIdOf(runId: string): string {
  return runId.replaceAll("-", "").toLowerCase();
}

/** A run's root span id: 16 hex digits derived from the run id, never all zeros. */
export function rootSpanIdOf(runId: string): string {
  const id = createHash("sha256").update(runId).digest("hex").slice(0, 16);
  return id === "0000000000000000" ? "0000000000000001" : id;
}

/**
 * When the run was created: a UUIDv7 (every run id the database makes) carries its
 * creation time in milliseconds in its first 48 bits. Undefined for any other version.
 */
export function createdAtOf(runId: string): number | undefined {
  const hex = traceIdOf(runId);
  if (hex.length !== 32 || hex[12] !== "7") return undefined;
  return Number.parseInt(hex.slice(0, 12), 16);
}

/**
 * Hands the next root span the ids of its run. The SDK asks the generator for a span's ids
 * inside startSpan, synchronously, so ids set just before that call are the ones it takes;
 * every other span gets random ids.
 */
class RunIdGenerator implements IdGenerator {
  #random = new RandomIdGenerator();
  next: { readonly traceId: string; readonly spanId: string } | undefined;

  generateTraceId(): string {
    return this.next?.traceId ?? this.#random.generateTraceId();
  }

  generateSpanId(): string {
    return this.next?.spanId ?? this.#random.generateSpanId();
  }
}

export interface TracerOptions {
  /** Export each span as it ends (tests); otherwise in batches. */
  readonly immediate?: boolean;
  /** The resource's service.instance.id, to tell engine processes apart. */
  readonly instanceId?: string;
  /** Milliseconds since the epoch; injectable so tests can fix it. */
  readonly now?: () => number;
}

export function createRunTracer(exporter: SpanExporter, options: TracerOptions = {}): RunTracer {
  const ids = new RunIdGenerator();
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      "service.name": "spool-engine",
      ...(options.instanceId === undefined ? {} : { "service.instance.id": options.instanceId }),
    }),
    idGenerator: ids,
    spanProcessors: [
      options.immediate === true
        ? new SimpleSpanProcessor({ exporter })
        : new BatchSpanProcessor({ exporter }),
    ],
  });
  const tracer = provider.getTracer("spool");
  const now = options.now ?? Date.now;

  /** The context of a run's root span, as a remote parent: it may end in another process. */
  const runContext = (runId: string) =>
    trace.setSpanContext(ROOT_CONTEXT, {
      traceId: traceIdOf(runId),
      spanId: rootSpanIdOf(runId),
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    });

  /** A step's span, ending now and starting its duration earlier; the caller ends it. */
  const stepSpan = (name: string, runId: string, durationMs: number, attributes: Attributes) => {
    const end = now();
    const span = tracer.startSpan(
      name,
      { kind: SpanKind.INTERNAL, startTime: end - durationMs, attributes },
      runContext(runId),
    );
    return { span, end };
  };

  return {
    stepRecorded(step) {
      const { span, end } = stepSpan(`step ${step.name}`, step.runId, step.durationMs, {
        "spool.run_id": step.runId,
        "spool.tenant_id": step.tenantId,
        "spool.workflow": step.workflow,
        "spool.step.seq": step.seq,
        "spool.step.name": step.name,
        "spool.step.kind": step.llm === undefined ? "run" : "llm",
        ...(step.llm === undefined
          ? {}
          : {
              "gen_ai.request.model": step.llm.model,
              "gen_ai.usage.input_tokens": step.llm.inputTokens,
              "gen_ai.usage.output_tokens": step.llm.outputTokens,
              ...(step.llm.costUsd === undefined ? {} : { "spool.llm.cost_usd": step.llm.costUsd }),
            }),
      });
      span.end(end);
    },

    stepFailed(failure) {
      const { span, end } = stepSpan(`step ${failure.name}`, failure.runId, failure.durationMs, {
        "spool.run_id": failure.runId,
        "spool.tenant_id": failure.tenantId,
        "spool.workflow": failure.workflow,
        "spool.step.seq": failure.seq,
        "spool.step.name": failure.name,
        "spool.step.failure": failure.failure,
        "spool.step.outcome": failure.outcome,
      });
      span.addEvent("exception", {
        "exception.type": failure.error.type,
        "exception.message": failure.error.message,
      });
      span.setStatus({ code: SpanStatusCode.ERROR, message: failure.error.type });
      span.end(end);
    },

    runEnded(run) {
      const end = now();
      ids.next = { traceId: traceIdOf(run.runId), spanId: rootSpanIdOf(run.runId) };
      let span;
      try {
        span = tracer.startSpan(
          `run ${run.workflow ?? ""}`.trimEnd(),
          {
            root: true,
            kind: SpanKind.INTERNAL,
            startTime: createdAtOf(run.runId) ?? end,
            attributes: {
              "spool.run_id": run.runId,
              "spool.run.status": run.status,
              ...(run.workflow === undefined ? {} : { "spool.workflow": run.workflow }),
              ...(run.tenantId === undefined ? {} : { "spool.tenant_id": run.tenantId }),
              ...(run.reason === undefined ? {} : { "spool.run.reason": run.reason }),
            },
          },
          ROOT_CONTEXT,
        );
      } finally {
        ids.next = undefined;
      }
      if (run.status === "failed") {
        span.setStatus({ code: SpanStatusCode.ERROR, message: run.reason ?? "failed" });
      }
      span.end(end);
    },

    shutdown: () => provider.shutdown(),
  };
}

/** Traces to an OTLP/HTTP endpoint such as Jaeger's or Tempo's `/v1/traces`. */
export function createOtlpRunTracer(url: string, instanceId: string): RunTracer {
  return createRunTracer(new OTLPTraceExporter({ url }), { instanceId });
}
