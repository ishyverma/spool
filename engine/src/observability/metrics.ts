import { Counter, Registry } from "prom-client";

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
  /** Tokens of recorded ctx.llm steps, by model and direction (input or output). */
  readonly llmTokens: Counter<"model" | "direction">;
  /** Cost of recorded ctx.llm steps with a configured price, by model. */
  readonly llmCostUsd: Counter<"model">;
}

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
  };
}
