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

/**
 * A step report names a different step than the journal holds at that position: the
 * workflow's code changed while the run was in flight, so replaying it would hand stored
 * results to the wrong steps. Not retryable.
 */
export class StepMismatchError extends SpoolError {
  override readonly name = "StepMismatchError";
  override readonly code = "STEP_MISMATCH";
  override readonly retryable = false;

  constructor(seq: number) {
    super(
      `step ${String(seq)} was recorded as a different step; the workflow changed while the run was in flight`,
    );
  }
}

/** No run has this id. Not retryable: runs are never deleted, so it will not appear. */
export class RunNotFoundError extends SpoolError {
  override readonly name = "RunNotFoundError";
  override readonly code = "RUN_NOT_FOUND";
  override readonly retryable = false;

  constructor() {
    super("no run has this id");
  }
}

/** A run that is still in progress cannot be replayed; cancel it or let it finish first. */
export class RunNotFinishedError extends SpoolError {
  override readonly name = "RunNotFinishedError";
  override readonly code = "RUN_NOT_FINISHED";
  override readonly retryable = false;

  constructor() {
    super("only a finished run (succeeded, failed or cancelled) can be replayed");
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

/**
 * The engine already serves as many worker streams as it allows; the worker should
 * reconnect after a backoff, here or through another engine.
 */
export class TooManyStreamsError extends SpoolError {
  override readonly name = "TooManyStreamsError";
  override readonly code = "TOO_MANY_STREAMS";
  override readonly retryable = true;

  constructor(limit: number) {
    super(`this engine serves at most ${String(limit)} worker streams; reconnect later`);
  }
}

/**
 * Postgres aborted the transaction to resolve a conflict with another (a deadlock or a
 * serialization failure). Nothing was applied, and the same request can be sent again.
 */
export class TransactionConflictError extends SpoolError {
  override readonly name = "TransactionConflictError";
  override readonly code = "TRANSACTION_CONFLICT";
  override readonly retryable = true;

  constructor(options: { readonly cause: unknown }) {
    super("the request conflicted with another and was not applied; send it again", options);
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
