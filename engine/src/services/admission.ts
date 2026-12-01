import { OverloadedError } from "../domain/errors.js";

export interface AdmissionOptions {
  /** Shed new work once this many tasks are queued or leased. */
  readonly maxQueueDepth: number;
  readonly retryAfterSeconds: number;
}

/**
 * Decides whether to accept new runs, from a queue depth measured in the background. The
 * limit is soft: between measurements it can be exceeded by the triggers of one interval,
 * which keeps the trigger path free of an extra query.
 */
export class AdmissionControl {
  #depth = 0;

  constructor(private readonly options: AdmissionOptions) {}

  get depth(): number {
    return this.#depth;
  }

  record(depth: number): void {
    this.#depth = depth;
  }

  /** Throws OverloadedError when the queue is full. */
  check(): void {
    if (this.#depth >= this.options.maxQueueDepth) {
      throw new OverloadedError(this.options.retryAfterSeconds);
    }
  }
}
