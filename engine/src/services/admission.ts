import { OverloadedError } from "../domain/errors.js";

export interface AdmissionOptions {
  /** Shed new work once this many tasks are queued or leased. */
  readonly maxQueueDepth: number;
  readonly retryAfterSeconds: number;
}

/**
 * Decides whether to accept new runs, from a queue depth measured in the background
 * (invariant 9). Below the limit every tenant is admitted. Once the queue is full, only
 * the tenants holding at least an equal share of the limit are shed (D102): one tenant's
 * burst fills the queue for itself, not for everyone, which fair claims (D101) cannot fix
 * on their own because a shed trigger never reaches the queue.
 *
 * The limit is soft. Between measurements it can be exceeded by one interval's triggers;
 * and the tenants admitted while it is full hold less than the limit between them, so the
 * queue stays under twice the limit. That keeps the trigger path free of an extra query.
 */
export class AdmissionControl {
  #depth = 0;
  /** Tasks per tenant with any, measured only while the queue is full; undefined if not. */
  #byTenant: ReadonlyMap<string, number> | undefined;

  constructor(private readonly options: AdmissionOptions) {}

  get depth(): number {
    return this.#depth;
  }

  /** Whether a queue this deep is full: the monitor then counts tasks per tenant too. */
  isFull(depth: number): boolean {
    return depth >= this.options.maxQueueDepth;
  }

  /** A new measurement: the depth, and while the queue is full, the tasks per tenant. */
  record(depth: number, byTenant?: ReadonlyMap<string, number>): void {
    this.#depth = depth;
    this.#byTenant = byTenant;
  }

  /** Throws OverloadedError when the queue is full and `tenantId` holds its share of it. */
  check(tenantId: string): void {
    if (!this.isFull(this.#depth)) return;
    const byTenant = this.#byTenant;
    // Without per-tenant counts nobody can be told apart: shed everyone, as when full.
    if (byTenant !== undefined) {
      const share = this.options.maxQueueDepth / Math.max(1, byTenant.size);
      if ((byTenant.get(tenantId) ?? 0) < share) return;
    }
    throw new OverloadedError(this.options.retryAfterSeconds);
  }
}
