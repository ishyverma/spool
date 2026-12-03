/**
 * Errors the SDK raises inside a run. Each has the engine's stable code, and `retryable`
 * says whether sending the same request again can succeed.
 */
export abstract class SpoolError extends Error {
  abstract readonly code: string;
  abstract readonly retryable: boolean;
}

/**
 * This worker no longer holds the run's lease: it expired, or another worker took the run
 * over. The run stops here; whoever holds the lease now replays it from the journal.
 */
export class LeaseLostError extends SpoolError {
  override readonly name = "LeaseLostError";
  override readonly code = "LEASE_LOST";
  override readonly retryable = false;

  /**
   * `afterResend`: the request had been sent before, on a connection that dropped before
   * the reply came. That first copy may have been applied, so for a completion this can
   * mean the run did finish.
   */
  constructor(readonly afterResend = false) {
    super("the lease on this run was lost; the run continues on another attempt");
  }
}

/**
 * A step's name differs from the one the journal holds at its position: the workflow's
 * code changed while the run was in flight. Replaying further would hand stored outputs
 * to the wrong steps, so the run stops and needs an operator.
 */
export class StepMismatchError extends SpoolError {
  override readonly name = "StepMismatchError";
  override readonly code = "STEP_MISMATCH";
  override readonly retryable = false;

  static at(seq: number, recorded: string, called: string): StepMismatchError {
    return new StepMismatchError(
      `step ${String(seq)} is "${called}" in this code but was recorded as "${recorded}"; the workflow changed while the run was in flight`,
    );
  }
}

/** The worker was stopped before the run finished; its lease expires and it runs again. */
export class WorkerStoppedError extends SpoolError {
  override readonly name = "WorkerStoppedError";
  override readonly code = "WORKER_STOPPED";
  override readonly retryable = false;

  constructor() {
    super("the worker stopped before the run finished");
  }
}

/** The connection to the engine dropped before the reply arrived. */
export class DisconnectedError extends SpoolError {
  override readonly name = "DisconnectedError";
  override readonly code = "DISCONNECTED";
  override readonly retryable = true;

  constructor() {
    super("the connection to the engine closed before the reply arrived");
  }
}

/** The engine rejected a request with a code the SDK has no class for. */
export class RequestFailedError extends SpoolError {
  override readonly name = "RequestFailedError";

  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/**
 * Throw this (or a subclass) from a step for an error that running the step again cannot
 * fix, such as invalid input or a 4xx answer: the run fails at once instead of retrying.
 */
export class NonRetryableError extends Error {
  override name = "NonRetryableError";
}

/**
 * A step threw; the failure was recorded and the run stopped on this worker. The engine
 * runs it again later from that step, or has failed the run. Workflow code that catches
 * this should let it propagate: the run can no longer make progress on this attempt.
 */
export class StepFailedError extends SpoolError {
  override readonly name = "StepFailedError";
  override readonly code = "STEP_FAILED";

  constructor(
    readonly step: string,
    readonly retryable: boolean,
    options: { readonly cause: unknown },
  ) {
    super(
      retryable
        ? `step "${step}" failed; the run will be retried from this step`
        : `step "${step}" failed with an error that is not retryable; the run fails`,
      options,
    );
  }
}

/**
 * The run went to sleep (ctx.sleep): the engine recorded the sleep and took the run back, and
 * queues it again for any worker once the time has passed. Thrown out of ctx.sleep to stop
 * the workflow on this worker; let it propagate.
 */
/**
 * Stops a run whose step must wait for its rate limit (StepOptions.rateLimit): its token is
 * reserved and the run resumes on a worker once the token is due, without holding this one.
 */
export class RunThrottledError extends SpoolError {
  override readonly name = "RunThrottledError";
  override readonly code = "RUN_THROTTLED";
  override readonly retryable = false;

  constructor(
    readonly key: string,
    readonly waitMs: number,
  ) {
    super(
      `the run waits ${String(waitMs)} ms for rate limit "${key}"; it resumes on a worker after that`,
    );
  }
}

export class RunSleepingError extends SpoolError {
  override readonly name = "RunSleepingError";
  override readonly code = "RUN_SLEEPING";
  override readonly retryable = false;

  constructor(readonly durationMs: number) {
    super(`the run is sleeping for ${String(durationMs)} ms; it resumes on a worker after that`);
  }
}

/**
 * The run is waiting for an event (ctx.waitForEvent): the engine took it back and queues it
 * again once the event arrives or the wait times out. Thrown out of ctx.waitForEvent to
 * stop the workflow on this worker; let it propagate.
 */
export class RunWaitingError extends SpoolError {
  override readonly name = "RunWaitingError";
  override readonly code = "RUN_WAITING";
  override readonly retryable = false;

  constructor(readonly event: string) {
    super(`the run is waiting for the event "${event}"; it resumes on a worker after that`);
  }
}

/** Ordinary flow when a run stops: logged, not treated as a workflow failure. */
export function isRunStop(error: unknown): error is LeaseLostError | WorkerStoppedError {
  return error instanceof LeaseLostError || error instanceof WorkerStoppedError;
}
