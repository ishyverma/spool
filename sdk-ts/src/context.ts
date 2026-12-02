import type { JsonValue } from "@bufbuild/protobuf";
import { StepMismatchError } from "./errors.js";
import { toStoredJson } from "./json.js";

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

/**
 * Records a step with the engine and resolves once it is acknowledged; rejects when it
 * never can be (lease lost, step mismatch, worker stopped).
 */
export type StepRecorder = (step: StepResult) => Promise<void>;

/** What a workflow function receives. */
export interface WorkflowContext {
  readonly runId: string;
  readonly workflow: string;
  /** Which attempt at the run this is, from 1. A replay after a crash has a higher one. */
  readonly attempt: number;
  /**
   * Aborts when this worker must stop working on the run: its lease was lost or the worker
   * is shutting down. Pass it to fetches and other long operations so they stop early.
   */
  readonly signal: AbortSignal;
  /**
   * Runs `fn` once per run and records its output. When the run is replayed after a crash,
   * a recorded step returns its stored output without calling `fn` again. Steps run one at
   * a time, in the same order on every replay; their names identify them, so renaming or
   * reordering steps in a running workflow stops the run with a StepMismatchError.
   *
   * The output is stored as JSON and returned in that form, on the first run as on replays.
   */
  step<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
}

/**
 * The context for one attempt at a run. It walks the journal the engine sent with the task:
 * the first steps the code calls are matched against it by position and name and answered
 * from it; the first step past its end really runs.
 */
export class RunContext implements WorkflowContext {
  readonly #journal: readonly RecordedStep[];
  readonly #record: StepRecorder;
  #nextSeq = 0;
  #stepRunning = false;

  constructor(
    readonly runId: string,
    readonly workflow: string,
    readonly attempt: number,
    readonly signal: AbortSignal,
    journal: readonly RecordedStep[],
    record: StepRecorder,
  ) {
    this.#journal = journal;
    this.#record = record;
  }

  async step<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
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
      const recorded = this.#journal[seq];
      if (recorded !== undefined) {
        if (recorded.name !== name) throw StepMismatchError.at(seq, recorded.name, name);
        this.#nextSeq += 1;
        // The caller declares T; the SDK cannot check stored JSON against it (see step()).
        return recorded.output as T;
      }

      const started = performance.now();
      const output = toStoredJson(await fn(), `the output of step "${name}"`);
      const durationMs = Math.round(performance.now() - started);
      // The lease may have been lost while fn ran; the engine would reject the report.
      this.signal.throwIfAborted();
      await this.#record({ seq, name, output, durationMs });
      this.#nextSeq += 1;
      // As above: the JSON form of what fn returned, which is what a replay returns.
      return output as T;
    } finally {
      this.#stepRunning = false;
    }
  }
}
