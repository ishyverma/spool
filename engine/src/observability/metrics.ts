import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/**
 * The engine's Prometheus metrics, in a registry of its own rather than prom-client's
 * global one, so every engine and test gets independent counts.
 */
export interface EngineMetrics {
  readonly registry: Registry;
  /** Completions and step reports rejected by fencing: zombie or slow workers caught. */
  readonly fencedCompletions: Counter;
  /** Leases the reaper released: crashed or stuck workers. */
  readonly leaseExpired: Counter;
  /** Step attempts that threw and were reported. */
  readonly stepFailures: Counter;
  /** Runs moved to failed, by why: non_retryable, attempts_exhausted or lease_expired. */
  readonly runsFailed: Counter<"reason">;
  /** Parked runs queued again by the waker: sleeps ended, event waits timed out. */
  readonly runsWoken: Counter;
  /** Runs cancelled through the API before they finished. */
  readonly runsCancelled: Counter;
  /** Tokens of recorded ctx.llm steps, by model and direction (input or output). */
  readonly llmTokens: Counter<"model" | "direction">;
  /** Cost of recorded ctx.llm steps with a configured price, by model. */
  readonly llmCostUsd: Counter<"model">;
  /** Tasks queued or leased, by queue: the backlog, and the input for scaling workers. */
  readonly queueDepth: Gauge<"queue">;
  /** From a task's run_after to its claim, by queue: the delay users see. */
  readonly scheduleLag: Histogram<"queue">;
  /** One claim statement, the hottest query. */
  readonly claimDuration: Histogram;
  /** A recorded step's own duration, as its worker measured it, by workflow and step. */
  readonly stepDuration: Histogram<"workflow" | "step">;
  /** Steps that will run again, by why: step_error (it threw) or lease_expired. */
  readonly retries: Counter<"reason">;
}

/** Seconds, from a millisecond to an hour: claims and schedule lag sit at the low end. */
const LATENCY_BUCKETS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];
/** Seconds, for steps: tool calls in milliseconds, model calls in seconds to minutes. */
const STEP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900];

export function createMetrics(): EngineMetrics {
  const registry = new Registry();
  return {
    registry,
    fencedCompletions: new Counter({
      name: "spool_fenced_completions_total",
      help: "Completions and step reports rejected because the worker no longer held the lease for its attempt",
      registers: [registry],
    }),
    leaseExpired: new Counter({
      name: "spool_lease_expired_total",
      help: "Task leases that expired and were returned to the queue by the reaper",
      registers: [registry],
    }),
    stepFailures: new Counter({
      name: "spool_step_failures_total",
      help: "Step attempts that threw and were reported by a worker",
      registers: [registry],
    }),
    runsFailed: new Counter({
      name: "spool_runs_failed_total",
      help: "Runs moved to failed (the dead-letter state), by reason",
      labelNames: ["reason"],
      registers: [registry],
    }),
    runsWoken: new Counter({
      name: "spool_runs_woken_total",
      help: "Parked runs queued again because their sleep ended or their event wait timed out",
      registers: [registry],
    }),
    runsCancelled: new Counter({
      name: "spool_runs_cancelled_total",
      help: "Runs cancelled through the API before they finished",
      registers: [registry],
    }),
    llmTokens: new Counter({
      name: "spool_llm_tokens_total",
      help: "Tokens of recorded model calls (ctx.llm), each step counted once",
      labelNames: ["model", "direction"],
      registers: [registry],
    }),
    llmCostUsd: new Counter({
      name: "spool_llm_cost_usd_total",
      help: "Cost in USD of recorded model calls with a configured price, each step counted once",
      labelNames: ["model"],
      registers: [registry],
    }),
    queueDepth: new Gauge({
      name: "spool_queue_depth",
      help: "Tasks queued or leased, by queue, as last measured",
      labelNames: ["queue"],
      registers: [registry],
    }),
    scheduleLag: new Histogram({
      name: "spool_schedule_lag_seconds",
      help: "Time from a task becoming due (run_after) to its claim, by queue",
      labelNames: ["queue"],
      buckets: LATENCY_BUCKETS,
      registers: [registry],
    }),
    claimDuration: new Histogram({
      name: "spool_claim_duration_seconds",
      help: "Time one claim for a worker took, including its runs' inputs and journals",
      buckets: LATENCY_BUCKETS,
      registers: [registry],
    }),
    stepDuration: new Histogram({
      name: "spool_step_duration_seconds",
      help: "Duration of recorded steps as their workers measured them, by workflow and step",
      labelNames: ["workflow", "step"],
      buckets: STEP_BUCKETS,
      registers: [registry],
    }),
    retries: new Counter({
      name: "spool_retries_total",
      help: "Steps that will run again, by reason: step_error (the step threw) or lease_expired",
      labelNames: ["reason"],
      registers: [registry],
    }),
  };
}

/**
 * Adds Node's process metrics (CPU, memory, event loop delay, GC) to the registry, prefixed
 * `spool_`. Only the engine process does this: the event loop delay is the engine's
 * single-thread limit (docs/BENCHMARKS.md), and tests that create many registries skip it.
 */
export function collectProcessMetrics(metrics: EngineMetrics): void {
  collectDefaultMetrics({ register: metrics.registry, prefix: "spool_" });
}
