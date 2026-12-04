import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { toMilliseconds, type Duration } from "./duration.js";
import {
  NonRetryableError,
  RunSleepingError,
  RunThrottledError,
  RunWaitingError,
  StepFailedError,
  StepMismatchError,
} from "./errors.js";
import { toStoredJson } from "./json.js";

/** How many times a step may run in all, unless it says otherwise. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** The engine's bound on maxAttempts. */
export const MAX_ATTEMPTS = 100;
/** The engine keeps at most this much of an error message. */
const MAX_ERROR_MESSAGE = 4096;
const MAX_ERROR_TYPE = 128;

/** The name a sleep is recorded under; parenthesised so no step name collides with it. */
export const SLEEP_STEP_NAME = "(sleep)";

/** The name a wait for `event` is recorded under; renaming the event is a mismatch. */
export function waitStepName(event: string): string {
  return `(wait:${event})`;
}

/** The name a rate limit's token is recorded under, at the position before its step. */
export function rateStepName(key: string): string {
  return `(rate:${key})`;
}

/** The engine's bound on rate limit keys. */
const MAX_RATE_KEY = 128;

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
  /** Set for a model call. */
  readonly llm?: LlmUsage;
}

/** What a model call used, as the engine records it. */
export interface LlmUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What a ctx.llm function returns: the answer to keep, and what producing it used. */
export interface LlmCall<T> extends LlmUsage {
  /** Stored as the step's output and returned by ctx.llm, now and on replay. */
  readonly output: T;
}

/**
 * Passed to a ctx.llm function to show its text live as the model produces it: on the
 * run's event stream (`token` events) and in the dashboard, while someone is watching.
 * Best effort and never stored; the step's output is what is kept.
 */
export interface LlmStream {
  /** Text the model produced since the last call; empty text is ignored. */
  token(text: string): void;
}

/** The engine's bound on tokens per direction for one call. */
export const MAX_LLM_TOKENS = 100_000_000;

export interface SleepRequest {
  readonly seq: number;
  readonly name: string;
  readonly durationMs: number;
}

export interface WaitRequest {
  readonly seq: number;
  readonly name: string;
  readonly eventName: string;
  readonly match: JsonObject;
  readonly timeoutMs: number;
}

export interface WaitOptions {
  /**
   * How long to wait before giving up: whole milliseconds or a string such as "24h", at
   * most 365 days. Required, so no run waits forever by accident.
   */
  readonly timeout: Duration;
}

export interface StepFailure {
  readonly seq: number;
  readonly name: string;
  readonly error: { readonly type: string; readonly message: string };
  readonly retryable: boolean;
  readonly maxAttempts: number;
  readonly durationMs: number;
}

export interface ThrottleRequest {
  readonly seq: number;
  readonly name: string;
  readonly key: string;
  readonly cost: number;
}

export interface StepOptions {
  /**
   * How many times the step may run in all before the run fails, from 1 to 100. Default 3.
   * Retries wait a growing, randomised delay set by the engine.
   */
  readonly maxAttempts?: number;
  /**
   * A rate limit the step must respect, by key (set with LimitsService.SetRateLimit), such as
   * a model provider's account. Before the step runs for the first time the engine takes one
   * token from the key's bucket and records that as its own step, "(rate:<key>)", just
   * before this one. If the token is not due yet the run stops on this worker, without
   * holding it, and resumes once it is; the token is never taken twice, retries of the step
   * included. A key with no limit set does not limit. Adding or removing this option in a
   * running workflow shifts its steps, which is a StepMismatchError.
   */
  readonly rateLimit?: string;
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
  /**
   * Pauses the run for `duration` without holding this worker: the engine records the sleep
   * as the next step and takes the run back, and once the time has passed any worker picks
   * it up, replays it to here and goes on. A number is milliseconds; a string has a unit,
   * such as "30s", "15m", "24h" or "7d" (at most 365 days). The wait is measured on the
   * database clock and may end up to the engine's waker interval late.
   *
   * On this worker the call never returns: it throws RunSleepingError to stop the run, so
   * do not catch that. Like steps, sleeps run one at a time and in the same order on every
   * replay.
   */
  /**
   * A step that calls a model: `fn` makes the call and returns its answer as `output` with
   * the model's name and the tokens it used. Recorded like ctx.step (run once, replayed
   * from the journal, retried on failure, with ctx.idempotencyKey available) and also as a
   * model call, so the engine keeps the model, tokens, latency and cost (from its price
   * table) for the run's timeline and metrics. A replay returns the stored output without
   * calling the model, so a recorded call is never paid for twice. `fn` may pass the text
   * it streams from the model to `stream.token(text)` for anyone following the run live.
   */
  llm<T>(
    name: string,
    fn: (stream: LlmStream) => LlmCall<T> | Promise<LlmCall<T>>,
    options?: StepOptions,
  ): Promise<T>;
  sleep(duration: Duration): Promise<void>;
  /**
   * Pauses the run until an event named `event` arrives whose payload contains `match`
   * (sent with RunService.SendEvent, for example by an approval UI or a webhook), and
   * returns that payload; returns null if none arrives within `timeout`. The run holds no
   * worker while it waits. An event that arrived after the run started, before the wait,
   * counts too, and each event reaches a run at most once.
   *
   * Match on something that identifies the run, such as `{ runId: ctx.runId }`, unless one
   * event should resume every run waiting for that name. Like ctx.sleep, the call stops the
   * run on this worker (throwing RunWaitingError); the run resumes on a worker once the
   * wait ends. Waits are recorded under "(wait:<event>)", so changing the event name of a
   * wait in a running workflow is a StepMismatchError.
   */
  waitForEvent<T extends JsonObject = JsonObject>(
    event: string,
    match: JsonObject,
    options: WaitOptions,
  ): Promise<T | null>;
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
  /** Resolves once the engine recorded the sleep and took the run back. */
  readonly recordSleep: (sleep: SleepRequest) => Promise<void>;
  /** Resolves once the engine registered the wait (or matched an earlier event). */
  readonly recordWait: (wait: WaitRequest) => Promise<void>;
  /** Resolves with how long until the token is due: 0 means go on; more, the run parked. */
  readonly recordThrottle: (throttle: ThrottleRequest) => Promise<number>;
  /** Sends a model call's text to live viewers; fire and forget. None in some tests. */
  readonly sendTokens?: (seq: number, text: string) => void;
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
    checkStepOptions(options);
    await this.#throttle(options, "ctx.step");
    // The caller declares T; the SDK cannot check stored JSON against it.
    return (await this.#runStep(
      name,
      "ctx.step",
      async () => ({ value: await fn() }),
      options,
    )) as T;
  }

  async llm<T>(
    name: string,
    fn: (stream: LlmStream) => LlmCall<T> | Promise<LlmCall<T>>,
    options: StepOptions = {},
  ): Promise<T> {
    checkStepOptions(options);
    await this.#throttle(options, "ctx.llm");
    const output = await this.#runStep(
      name,
      "ctx.llm",
      async () => {
        const stream = new TokenBuffer(
          this.#executingSeq ?? this.#nextSeq,
          this.#options.sendTokens,
        );
        try {
          const call = await fn(stream);
          return { value: call.output, llm: checkUsage(call, name) };
        } finally {
          stream.close();
        }
      },
      options,
    );
    // As for step: T is the caller's declaration of the stored output.
    return output as T;
  }

  /**
   * One step at the next position: replayed from the journal when recorded, otherwise run,
   * stored as JSON and reported, with its usage when it was a model call. A failure is
   * reported and stops the run.
   */
  async #runStep(
    name: string,
    what: string,
    fn: () => Promise<{ readonly value: unknown; readonly llm?: LlmUsage }>,
    options: StepOptions,
  ): Promise<JsonValue> {
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
      throw new RangeError(`maxAttempts must be an integer from 1 to ${String(MAX_ATTEMPTS)}`);
    }
    if (this.#stepRunning) {
      // Concurrent steps would take positions in whatever order they were called and
      // report in whatever order they finished, so replays could not match them up.
      throw new Error(
        `${what}("${name}") was called while another step was running; await each step before starting the next`,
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
        return recorded.output;
      }

      const started = performance.now();
      let output: JsonValue;
      let llm: LlmUsage | undefined;
      try {
        this.#executingSeq = seq;
        const result = await fn();
        output = toStoredJson(result.value, `the output of step "${name}"`);
        llm = result.llm;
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
      await this.#options.record({
        seq,
        name,
        output,
        durationMs,
        ...(llm === undefined ? {} : { llm }),
      });
      this.#nextSeq += 1;
      // The JSON form of what fn returned, which is what a replay returns.
      return output;
    } finally {
      this.#stepRunning = false;
      this.#executingSeq = undefined;
    }
  }

  /**
   * Takes the step's rate limit token, when it has one: replayed from the journal when
   * recorded; otherwise the engine takes it and records it at this position, and either the
   * step goes on or, if the token is not due yet, the run stops here and resumes later.
   */
  async #throttle(options: StepOptions, what: string): Promise<void> {
    const key = options.rateLimit;
    if (key === undefined) return;
    if (this.#stepRunning) {
      throw new Error(
        `${what} was called while another step was running; await each step before starting the next`,
      );
    }
    this.#stepRunning = true;
    try {
      this.signal.throwIfAborted();
      const seq = this.#nextSeq;
      const name = rateStepName(key);
      const recorded = this.#options.journal[seq];
      if (recorded !== undefined) {
        if (recorded.name !== name) throw StepMismatchError.at(seq, recorded.name, name);
        this.#nextSeq += 1;
        return;
      }
      const waitMs = await this.#options.recordThrottle({ seq, name, key, cost: 1 });
      this.#nextSeq += 1;
      if (waitMs > 0) {
        const reason = new RunThrottledError(key, waitMs);
        this.#options.stop(reason);
        throw reason;
      }
    } finally {
      this.#stepRunning = false;
    }
  }

  async sleep(duration: Duration): Promise<void> {
    const durationMs = toMilliseconds(duration);
    await this.#park(
      SLEEP_STEP_NAME,
      "ctx.sleep",
      (seq) => this.#options.recordSleep({ seq, name: SLEEP_STEP_NAME, durationMs }),
      () => new RunSleepingError(durationMs),
    );
  }

  async waitForEvent<T extends JsonObject = JsonObject>(
    event: string,
    match: JsonObject,
    options: WaitOptions,
  ): Promise<T | null> {
    if (event.length === 0) throw new RangeError("the event name must not be empty");
    const timeoutMs = toMilliseconds(options.timeout);
    const stored = toStoredJson(match, "the match of ctx.waitForEvent");
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
      throw new TypeError("the match of ctx.waitForEvent must be a JSON object");
    }
    const name = waitStepName(event);
    const output = await this.#park(
      name,
      "ctx.waitForEvent",
      (seq) => this.#options.recordWait({ seq, name, eventName: event, match: stored, timeoutMs }),
      () => new RunWaitingError(event),
    );
    // The engine records the event's payload, an object, or null on a timeout; the caller
    // declares T, which the SDK cannot check against the payload.
    return output as T | null;
  }

  /**
   * A step that parks the run: replayed from the journal when recorded (the sleep ended or
   * the wait was resolved), otherwise reported, after which the run stops on this worker.
   */
  async #park(
    name: string,
    what: string,
    report: (seq: number) => Promise<void>,
    stopped: () => Error,
  ): Promise<JsonValue> {
    if (this.#stepRunning) {
      throw new Error(
        `${what} was called while a step was running; call it between steps, not inside one`,
      );
    }
    this.#stepRunning = true;
    try {
      this.signal.throwIfAborted();
      const seq = this.#nextSeq;
      const recorded = this.#options.journal[seq];
      if (recorded !== undefined) {
        if (recorded.name !== name) throw StepMismatchError.at(seq, recorded.name, name);
        this.#nextSeq += 1;
        return recorded.output;
      }
      await report(seq);
      this.#nextSeq += 1;
      const reason = stopped();
      this.#options.stop(reason);
      throw reason;
    } finally {
      this.#stepRunning = false;
    }
  }
}

/** Rejects options the engine would refuse, before anything is reported or taken. */
function checkStepOptions(options: StepOptions): void {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be an integer from 1 to ${String(MAX_ATTEMPTS)}`);
  }
  const key = options.rateLimit;
  if (key !== undefined && (key.length === 0 || key.length > MAX_RATE_KEY)) {
    throw new RangeError(`rateLimit must be a key of 1 to ${String(MAX_RATE_KEY)} characters`);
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

/** A token count the engine accepts. */
function isTokenCount(value: unknown): boolean {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_LLM_TOKENS
  );
}

/**
 * The usage a ctx.llm function returned, checked before anything is reported. A bad one is
 * a bug in the function (a missing count, a wrong field), which running it again would not
 * fix, so it fails the step for good.
 */
function checkUsage(call: LlmUsage, step: string): LlmUsage {
  const { model, inputTokens, outputTokens } = call;
  if (typeof model !== "string" || model.length === 0 || model.length > 128) {
    throw new NonRetryableError(
      `ctx.llm("${step}") must return the model name (1 to 128 characters)`,
    );
  }
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) {
    throw new NonRetryableError(
      `ctx.llm("${step}") must return inputTokens and outputTokens as whole numbers from 0 to ${String(MAX_LLM_TOKENS)}`,
    );
  }
  return { model, inputTokens, outputTokens };
}

/** How often streamed text is sent, and the most held before it is sent at once. */
const TOKEN_FLUSH_MS = 100;
const TOKEN_FLUSH_BYTES = 16 * 1024;

/**
 * Collects a ctx.llm call's streamed text and sends it in batches, every TOKEN_FLUSH_MS or
 * once TOKEN_FLUSH_BYTES are waiting, and what is left when the call ends: one message per
 * batch instead of one per token.
 */
class TokenBuffer implements LlmStream {
  #text = "";
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(
    private readonly seq: number,
    private readonly send: ((seq: number, text: string) => void) | undefined,
  ) {}

  token(text: string): void {
    if (this.#closed || this.send === undefined || text === "") return;
    this.#text += text;
    if (this.#text.length >= TOKEN_FLUSH_BYTES) this.#flush();
    else
      this.#timer ??= setTimeout(() => {
        this.#flush();
      }, TOKEN_FLUSH_MS);
  }

  close(): void {
    this.#flush();
    this.#closed = true;
  }

  #flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    // Pieces of at most TOKEN_FLUSH_BYTES characters, split between code points, so one
    // large token() never makes a message over the engine's 64 KiB bound.
    let piece = "";
    for (const char of this.#text) {
      if (piece.length + char.length > TOKEN_FLUSH_BYTES) {
        this.send?.(this.seq, piece);
        piece = "";
      }
      piece += char;
    }
    if (piece !== "") this.send?.(this.seq, piece);
    this.#text = "";
  }
}
