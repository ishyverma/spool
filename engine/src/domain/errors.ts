/**
 * Errors with a stable code that callers may act on. `retryable` says whether the same
 * request can succeed later; it drives retry behaviour.
 */
export abstract class SpoolError extends Error {
  abstract readonly code: string;
  abstract readonly retryable: boolean;
}

export class InvalidArgumentError extends SpoolError {
  override readonly name = "InvalidArgumentError";
  override readonly code = "INVALID_ARGUMENT";
  override readonly retryable = false;
}

export class IdempotencyConflictError extends SpoolError {
  override readonly name = "IdempotencyConflictError";
  override readonly code = "IDEMPOTENCY_CONFLICT";
  override readonly retryable = false;

  constructor() {
    super("idempotency key was already used with different input");
  }
}

/**
 * A completion whose lease was lost: it expired, another worker claimed the task with a
 * newer attempt, or the task already finished. The result was discarded. Not retryable:
 * the same request can never succeed, and the worker must drop the task.
 */
export class LeaseLostError extends SpoolError {
  override readonly name = "LeaseLostError";
  override readonly code = "LEASE_LOST";
  override readonly retryable = false;

  constructor() {
    super("the lease for this attempt is no longer held; the result was discarded");
  }
}

/** The engine is at capacity; the same request may succeed after `retryAfterSeconds`. */
export class OverloadedError extends SpoolError {
  override readonly name = "OverloadedError";
  override readonly code = "OVERLOADED";
  override readonly retryable = true;

  constructor(readonly retryAfterSeconds: number) {
    super("too much work is queued; retry later");
  }
}

/** The database could not be reached or dropped the connection; retrying may succeed. */
export class DatabaseUnavailableError extends SpoolError {
  override readonly name = "DatabaseUnavailableError";
  override readonly code = "DATABASE_UNAVAILABLE";
  override readonly retryable = true;

  constructor(options: { readonly cause: unknown }) {
    super("the database is unavailable; retry later", options);
  }
}
