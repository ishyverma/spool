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
  };
}
