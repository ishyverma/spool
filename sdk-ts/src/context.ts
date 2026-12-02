import type { JsonValue } from "@bufbuild/protobuf";
import { NonRetryableError, StepFailedError, StepMismatchError } from "./errors.js";
import { toStoredJson } from "./json.js";

/** How many times a step may run in all, unless it says otherwise. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** The engine's bound on maxAttempts. */
export const MAX_ATTEMPTS = 100;
/** The engine keeps at most this much of an error message. */
const MAX_ERROR_MESSAGE = 4096;
const MAX_ERROR_TYPE = 128;

/** A step the engine has already recorded for this run. */
export interface RecordedStep {
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
}

export interface StepResult {
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
}

export interface StepFailure {
  readonly seq: number;
  readonly name: string;
  readonly error: { readonly type: string; readonly message: string };
  readonly retryable: boolean;
  readonly maxAttempts: number;
  readonly durationMs: number;
}

export interface StepOptions {
  /**
   * How many times the step may run in all before the run fails, from 1 to 100. Default 3.
   * Retries wait a growing, randomised delay set by the engine.
   */
  readonly maxAttempts?: number;
}

/** What a workflow function receives. */
export interface WorkflowContext {
  readonly runId: string;
  readonly workflow: string;
  /** Which attempt at the run this is, from 1. A replay after a crash has a higher one. */
  readonly attempt: number;
  /**
   * Aborts when this worker must stop working on the run: its lease was lost, a step
   * failed, or the worker is shutting down. Pass it to fetches and other long operations
   * so they stop early.
   */
  readonly signal: AbortSignal;
  /**
   * Runs `fn` once per run and records its output. When the run is replayed after a crash,
   * a recorded step returns its stored output without calling `fn` again. Steps run one at
   * a time, in the same order on every replay; their names identify them, so renaming or
   * reordering steps in a running workflow stops the run with a StepMismatchError.
   *
   * If `fn` throws, the failure is recorded and the run stops on this worker: the engine
   * runs it again later from this step, up to `maxAttempts` times, or fails the run at once
   * if the error is a NonRetryableError.
   *
   * The output is stored as JSON and returned in that form, on the first run as on replays.
   */
  step<T>(name: string, fn: () => T | Promise<T>, options?: StepOptions): Promise<T>;
  /**
   * A key for the step that is running, the same on every try of that step: after a
   * failure, after a crash, on another worker. Pass it to APIs that deduplicate requests
   * (payment, email, most HTTP APIs with an `Idempotency-Key` header), so a step that runs
   * twice has its effect once. `${runId}:${position}`. Only available inside a step
   * function; reading it anywhere else throws.
   */
  readonly idempotencyKey: string;
}

export interface RunContextOptions {
  readonly runId: string;
  readonly workflow: string;
  readonly attempt: number;
  /** The run's signal; `stop` aborts it. */
  readonly signal: AbortSignal;
  readonly journal: readonly RecordedStep[];
  /** Resolves once the engine acknowledged the step; rejects when it never can. */
  readonly record: (step: StepResult) => Promise<void>;
  /** Resolves once the engine recorded the failure and released the run. */
  readonly recordFailure: (failure: StepFailure) => Promise<void>;
  /** Stops the run on this worker. */
  readonly stop: (reason: Error) => void;
}

/**
 * The context for one attempt at a run. It walks the journal the engine sent with the task:
 * the first steps the code calls are matched against it by position and name and answered
 * from it; the first step past its end really runs.
 */
export class RunContext implements WorkflowContext {
  readonly runId: string;
  readonly workflow: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly #options: RunContextOptions;
  #nextSeq = 0;
  #stepRunning = false;
  /** The position whose function is running, for idempotencyKey. */
  #executingSeq: number | undefined;

  constructor(options: RunContextOptions) {
    this.runId = options.runId;
    this.workflow = options.workflow;
    this.attempt = options.attempt;
    this.signal = options.signal;
    this.#options = options;
  }

  get idempotencyKey(): string {
    if (this.#executingSeq === undefined) {
      throw new Error(
        "ctx.idempotencyKey is only available inside a step function: outside one, no step is running to name",
      );
    }
    return `${this.runId}:${String(this.#executingSeq)}`;
  }

  /** The position the next step will take: where a failure outside a step is charged. */
  get nextSeq(): number {
    return this.#nextSeq;
  }

  async step<T>(name: string, fn: () => T | Promise<T>, options: StepOptions = {}): Promise<T> {
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
      throw new RangeError(`maxAttempts must be an integer from 1 to ${String(MAX_ATTEMPTS)}`);
    }
    if (this.#stepRunning) {
      // Concurrent steps would take positions in whatever order they were called and
      // report in whatever order they finished, so replays could not match them up.
      throw new Error(
        `ctx.step("${name}") was called while another step was running; await each step before starting the next`,
      );
    }
    this.#stepRunning = true;
    try {
      // A run whose lease is gone stops before its next step, recorded or not.
      this.signal.throwIfAborted();
      const seq = this.#nextSeq;
      const recorded = this.#options.journal[seq];
      if (recorded !== undefined) {
        if (recorded.name !== name) throw StepMismatchError.at(seq, recorded.name, name);
        this.#nextSeq += 1;
        // The caller declares T; the SDK cannot check stored JSON against it (see step()).
        return recorded.output as T;
      }

      const started = performance.now();
      let output: JsonValue;
      try {
        this.#executingSeq = seq;
        output = toStoredJson(await fn(), `the output of step "${name}"`);
      } catch (error) {
        // Stopped for another reason while fn ran: that reason wins, and nothing is reported.
        this.signal.throwIfAborted();
        const retryable = !(error instanceof NonRetryableError);
        await this.#options.recordFailure({
          seq,
          name,
          error: describe(error),
          retryable,
          maxAttempts,
          durationMs: Math.round(performance.now() - started),
        });
        const stopped = new StepFailedError(name, retryable, { cause: error });
        this.#options.stop(stopped);
        throw stopped;
      }
      const durationMs = Math.round(performance.now() - started);
      // The lease may have been lost while fn ran; the engine would reject the report.
      this.signal.throwIfAborted();
      await this.#options.record({ seq, name, output, durationMs });
      this.#nextSeq += 1;
      // As above: the JSON form of what fn returned, which is what a replay returns.
      return output as T;
    } finally {
      this.#stepRunning = false;
      this.#executingSeq = undefined;
    }
  }
}

/**
 * What the engine keeps of an error: its class and message, bounded and storable. Never the
 * stack, which can carry paths and data.
 */
export function describe(error: unknown): { type: string; message: string } {
  const type = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return {
    type: storable(type, MAX_ERROR_TYPE) || "Error",
    message: storable(message, MAX_ERROR_MESSAGE) || "(no message)",
  };
}

/** Postgres text cannot hold NUL or unpaired surrogates; the engine rejects both. */
function storable(text: string, max: number): string {
  return text.replaceAll("\0", "").toWellFormed().slice(0, max).toWellFormed();
}
