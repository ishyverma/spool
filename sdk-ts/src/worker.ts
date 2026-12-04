import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { create, fromJson, toJson, type MessageInitShape } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { createClient, type Transport } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
  ConnectRequestSchema,
  WorkerService,
  type Ack,
  type ClaimedTask,
  type ConnectRequest,
  type ConnectResponse,
  type Failure,
} from "@spool/proto/spool/v1/workers_pb";
import { abortable, backoffDelay, sleep, type BackoffPolicy } from "./backoff.js";
import { Channel } from "./channel.js";
import {
  DEFAULT_MAX_ATTEMPTS,
  describe,
  RunContext,
  type RecordedStep,
  type StepFailure,
} from "./context.js";
import {
  DisconnectedError,
  LeaseLostError,
  NonRetryableError,
  RequestFailedError,
  RunSleepingError,
  RunThrottledError,
  RunWaitingError,
  StepFailedError,
  StepMismatchError,
  WorkerStoppedError,
  isRunStop,
} from "./errors.js";
import { toStoredJson } from "./json.js";
import { consoleLogger, type Logger } from "./logger.js";
import type { Workflow } from "./workflow.js";

type RequestInit = MessageInitShape<typeof ConnectRequestSchema>;
type RequestKind = NonNullable<RequestInit["kind"]>;
type Reply = Extract<ConnectResponse["kind"], { case: "ack" | "failure" | "heartbeatAck" }>;

/** The engine renews at most this many leases per heartbeat. */
const MAX_CONCURRENCY = 1000;
/** The step name a failure thrown outside any step is recorded under. */
const OUTSIDE_A_STEP = "(outside a step)";
/** After a half-close, how long the engine gets to end the stream before it is cut. */
const CLOSE_GRACE_MS = 5000;

interface WorkerSettings {
  /** The workflows this worker runs. Names must be unique. */
  readonly workflows: readonly Workflow<never>[];
  /** Runs at once; the engine never sends more. Default 10. */
  readonly concurrency?: number;
  /** Default "default". */
  readonly queue?: string;
  /** Who holds the leases; stable across reconnects. Default: host, pid and a random suffix. */
  readonly workerId?: string;
  readonly logger?: Logger;
  /** Delays between reconnects and between resends of a request. */
  readonly backoff?: Partial<BackoffPolicy>;
  /** How long stop() lets running runs finish before abandoning them. Default 30 s. */
  readonly drainTimeoutMs?: number;
}

export type WorkerOptions = WorkerSettings &
  (
    | { readonly url: string; readonly apiKey: string }
    /** A ready-made transport, for custom TLS, interceptors or tests. Needs HTTP/2. */
    | { readonly transport: Transport }
  );

interface ActiveRun {
  readonly taskId: bigint;
  readonly attempt: number;
  readonly controller: AbortController;
  /** Requests for this run awaiting the engine's reply; see #heartbeat. */
  inFlight: number;
}

/** One stream to the engine. Replies are matched to requests by id. */
class Connection {
  readonly requests = new Channel<ConnectRequest>();
  readonly abort = new AbortController();
  readonly #pending = new Map<bigint, (reply: Reply | DisconnectedError) => void>();
  #open = true;
  #heartbeat: NodeJS.Timeout | undefined;
  #heartbeatInFlight = false;
  isReady = false;

  send(request: RequestInit): void {
    this.requests.push(create(ConnectRequestSchema, request));
  }

  /** Resolves with the ack or failure; rejects with DisconnectedError if the stream ends first. */
  request(requestId: bigint, kind: RequestKind): Promise<Reply> {
    if (!this.#open) return Promise.reject(new DisconnectedError());
    return new Promise((resolve, reject) => {
      this.#pending.set(requestId, (reply) => {
        if (reply instanceof DisconnectedError) reject(reply);
        else resolve(reply);
      });
      this.send({ kind });
    });
  }

  settle(reply: Reply): void {
    const waiter = this.#pending.get(reply.value.requestId);
    this.#pending.delete(reply.value.requestId);
    waiter?.(reply);
  }

  startHeartbeat(intervalMs: number, beat: () => Promise<void>): void {
    this.#heartbeat = setInterval(() => {
      // A slow engine must not pile up heartbeats; the next tick tries again.
      if (this.#heartbeatInFlight) return;
      this.#heartbeatInFlight = true;
      void beat().finally(() => {
        this.#heartbeatInFlight = false;
      });
    }, intervalMs);
  }

  /** The worker sends nothing more; the engine ends the stream once it has answered. */
  finish(): void {
    this.requests.close();
  }

  close(): void {
    this.#open = false;
    clearInterval(this.#heartbeat);
    this.requests.close();
    for (const waiter of this.#pending.values()) waiter(new DisconnectedError());
    this.#pending.clear();
  }
}

/**
 * Runs workflows for the engine. It keeps one stream open, reconnecting with backoff when
 * it drops, and pulls as many tasks as it has free slots. Each task runs its workflow
 * from the top, with recorded steps answered from the journal. Heartbeats renew the leases
 * of running runs; a run whose lease is lost is stopped before its next step.
 *
 * Execution is at least once: a step whose report never reached the engine runs again on
 * the next attempt. Give side effects an idempotency key.
 */
export class Worker {
  readonly workerId: string;
  readonly #workflows: ReadonlyMap<string, Workflow<never>>;
  readonly #transport: Transport;
  readonly #concurrency: number;
  readonly #queue: string;
  readonly #logger: Logger;
  readonly #backoff: BackoffPolicy;
  readonly #drainTimeoutMs: number;
  readonly #runs = new Map<bigint, ActiveRun>();
  /** Aborted once the worker has stopped for good: no reconnects, no new runs. */
  readonly #closed = new AbortController();
  #connection: Connection | undefined;
  #connectionChanged = Promise.withResolvers<undefined>();
  #runFinished = Promise.withResolvers<undefined>();
  #draining = false;
  #loop: Promise<void> | undefined;
  #nextRequestId = 1n;

  constructor(options: WorkerOptions) {
    const names = options.workflows.map((w) => w.name);
    if (names.length === 0) throw new Error("a worker needs at least one workflow");
    if (new Set(names).size !== names.length) throw new Error("workflow names must be unique");
    const concurrency = options.concurrency ?? 10;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
      throw new Error(`concurrency must be an integer from 1 to ${String(MAX_CONCURRENCY)}`);
    }
    this.#workflows = new Map(options.workflows.map((w) => [w.name, w]));
    this.#transport =
      "transport" in options
        ? options.transport
        : createConnectTransport({
            baseUrl: options.url,
            httpVersion: "2",
            useBinaryFormat: true,
            interceptors: [
              (next) => (request) => {
                request.header.set("authorization", `Bearer ${options.apiKey}`);
                return next(request);
              },
            ],
          });
    this.#concurrency = concurrency;
    this.#queue = options.queue ?? "default";
    this.workerId =
      options.workerId ?? `${hostname()}-${String(process.pid)}-${randomUUID().slice(0, 8)}`;
    this.#logger = options.logger ?? consoleLogger;
    this.#backoff = { baseMs: 100, capMs: 5000, ...options.backoff };
    this.#drainTimeoutMs = options.drainTimeoutMs ?? 30_000;
  }

  /** Connects and starts taking work. Returns at once; the worker runs until stop(). */
  start(): void {
    if (this.#loop !== undefined) throw new Error("the worker was already started");
    this.#loop = this.#connectLoop();
  }

  /**
   * Stops taking work, lets running runs finish (up to drainTimeoutMs, after which they are
   * abandoned and their leases expire), then closes the stream.
   */
  async stop(): Promise<void> {
    const loop = this.#loop;
    if (loop === undefined) return;
    if (!this.#draining) {
      this.#draining = true;
      await this.#drain();
      this.#closed.abort(new WorkerStoppedError());
      const connection = this.#connection;
      connection?.finish();
      const cut = setTimeout(() => {
        connection?.abort.abort();
      }, CLOSE_GRACE_MS);
      await loop;
      clearTimeout(cut);
    }
    await loop;
  }

  /** Runs currently in progress, for monitoring. */
  get activeRuns(): number {
    return this.#runs.size;
  }

  async #drain(): Promise<void> {
    const timedOut = new AbortController();
    const timer = setTimeout(() => {
      timedOut.abort();
    }, this.#drainTimeoutMs);
    const expired = new Promise<void>((resolve) => {
      timedOut.signal.addEventListener("abort", () => {
        resolve();
      });
    });
    // Tasks already pulled can still arrive while draining; they run too.
    while (this.#runs.size > 0 && !timedOut.signal.aborted) {
      await Promise.race([this.#runFinished.promise, expired]);
    }
    clearTimeout(timer);
    for (const run of this.#runs.values()) run.controller.abort(new WorkerStoppedError());
  }

  async #connectLoop(): Promise<void> {
    let failures = 0;
    while (!this.#isClosed()) {
      const connection = new Connection();
      connection.send({
        kind: {
          case: "hello",
          value: {
            workerId: this.workerId,
            workflows: [...this.#workflows.keys()],
            queue: this.#queue,
            pull: this.#freeSlots(),
          },
        },
      });
      this.#setConnection(connection);
      let error: unknown;
      try {
        await this.#serve(connection);
      } catch (caught) {
        error = caught;
      }
      connection.close();
      this.#setConnection(undefined);
      if (this.#isClosed()) return;

      // Runs keep going while disconnected; their reports wait for the next connection.
      this.#logger.warn(
        { workerId: this.workerId, err: error, activeRuns: this.#runs.size },
        error === undefined ? "the engine closed the stream" : "the stream to the engine failed",
      );
      if (connection.isReady) failures = 0;
      try {
        await sleep(backoffDelay(failures, this.#backoff), this.#closed.signal);
      } catch {
        return;
      }
      failures += 1;
    }
  }

  async #serve(connection: Connection): Promise<void> {
    const client = createClient(WorkerService, this.#transport);
    for await (const response of client.connect(connection.requests, {
      signal: connection.abort.signal,
    })) {
      const { kind } = response;
      switch (kind.case) {
        case "ready":
          connection.isReady = true;
          this.#logger.info({ workerId: this.workerId }, "connected to the engine");
          connection.startHeartbeat(kind.value.heartbeatIntervalMs, () =>
            this.#heartbeat(connection),
          );
          break;
        case "task":
          this.#startRun(kind.value);
          break;
        case "ack":
        case "failure":
        case "heartbeatAck":
          connection.settle(kind);
          break;
        case undefined:
          // A message kind from a newer engine; nothing here depends on it.
          break;
      }
    }
  }

  #setConnection(connection: Connection | undefined): void {
    this.#connection = connection;
    const changed = this.#connectionChanged;
    this.#connectionChanged = Promise.withResolvers<undefined>();
    changed.resolve(undefined);
  }

  /** A method, not a property read, so the loop re-reads it after each await. */
  #isClosed(): boolean {
    return this.#closed.signal.aborted;
  }

  #freeSlots(): number {
    return this.#draining ? 0 : Math.max(0, this.#concurrency - this.#runs.size);
  }

  /** A slot came free: ask for one more task. While disconnected the next hello counts it. */
  #releaseSlot(): void {
    if (this.#draining) return;
    this.#connection?.send({ kind: { case: "pull", value: { count: 1 } } });
  }

  /**
   * Renews the leases of running runs. Sent even with none: it is also the keep-alive that
   * stops the engine closing an idle stream (an empty heartbeat costs it no database work).
   */
  async #heartbeat(connection: Connection): Promise<void> {
    const runs = [...this.#runs.values()];
    const requestId = this.#nextRequestId++;
    let reply: Reply;
    try {
      reply = await connection.request(requestId, {
        case: "heartbeat",
        value: {
          requestId,
          leases: runs.map((run) => ({ taskId: run.taskId, attempt: run.attempt })),
        },
      });
    } catch {
      // The stream dropped; the next connection heartbeats.
      return;
    }
    if (reply.case !== "heartbeatAck") {
      this.#logger.warn(
        { workerId: this.workerId, code: reply.case === "failure" ? reply.value.code : reply.case },
        "heartbeat failed",
      );
      return;
    }
    for (const lost of reply.value.lost) {
      const run = this.#runs.get(lost.taskId);
      // A run with a request in flight is left to that request's reply. The request may be
      // what ended the lease, such as a completion the engine committed before this
      // heartbeat looked; if the lease was really lost, the reply says so (LEASE_LOST).
      if (run?.attempt === lost.attempt && run.inFlight === 0) {
        run.controller.abort(new LeaseLostError());
      }
    }
  }

  #startRun(task: ClaimedTask): void {
    const fields = {
      workerId: this.workerId,
      runId: task.runId,
      taskId: String(task.taskId),
      attempt: task.attempt,
      workflow: task.workflow,
    };
    if (this.#closed.signal.aborted) {
      this.#logger.warn(fields, "task arrived after the worker stopped; its lease will expire");
      return;
    }
    const workflow = this.#workflows.get(task.workflow);
    const journal = task.journal.map((entry) => ({
      seq: entry.seq,
      name: entry.name,
      output: entry.output === undefined ? null : toJson(ValueSchema, entry.output),
    }));
    if (workflow === undefined || journal.some((entry, index) => entry.seq !== index)) {
      // The engine only sends listed workflows and complete journals; this is a bug.
      this.#logger.error(fields, "task cannot be run; its lease will expire");
      this.#releaseSlot();
      return;
    }

    const previous = this.#runs.get(task.taskId);
    if (previous !== undefined) {
      // This worker lost the lease and claimed the task again: the old attempt is stale.
      previous.controller.abort(new LeaseLostError());
      this.#releaseSlot();
    }
    const run: ActiveRun = {
      taskId: task.taskId,
      attempt: task.attempt,
      controller: new AbortController(),
      inFlight: 0,
    };
    this.#runs.set(task.taskId, run);
    void this.#execute(task, workflow, journal, run, fields).finally(() => {
      if (this.#runs.get(task.taskId) === run) {
        this.#runs.delete(task.taskId);
        this.#releaseSlot();
      }
      const finished = this.#runFinished;
      this.#runFinished = Promise.withResolvers<undefined>();
      finished.resolve(undefined);
    });
  }

  async #execute(
    task: ClaimedTask,
    workflow: Workflow<never>,
    journal: RecordedStep[],
    run: ActiveRun,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const { controller } = run;
    const { signal } = controller;
    const deliver = (
      build: (requestId: bigint) => RequestKind,
      log: Record<string, unknown>,
    ): Promise<Ack> => this.#deliver(build, signal, log, run);
    const lease = { taskId: task.taskId, attempt: task.attempt };
    const recordFailure = async (failure: StepFailure) => {
      await deliver(
        (requestId) => ({
          case: "stepFailure",
          value: { requestId, ...lease, ...failure },
        }),
        { ...fields, stepSeq: failure.seq },
      );
    };
    const ctx = new RunContext({
      runId: task.runId,
      workflow: task.workflow,
      attempt: task.attempt,
      signal,
      journal,
      record: async (step) => {
        await deliver(
          (requestId) => ({
            case: "step",
            value: {
              requestId,
              ...lease,
              seq: step.seq,
              name: step.name,
              output: fromJson(ValueSchema, step.output),
              durationMs: step.durationMs,
              ...(step.llm === undefined ? {} : { llm: step.llm }),
            },
          }),
          { ...fields, stepSeq: step.seq },
        );
      },
      recordFailure,
      sendTokens: (seq, text) => {
        // Not answered, so not tracked: text sent while disconnected is simply lost.
        this.#connection?.send({
          kind: { case: "llmTokens", value: { ...lease, seq, text } },
        });
      },
      recordSleep: async (sleep) => {
        await deliver(
          (requestId) => ({
            case: "sleep",
            value: { requestId, ...lease, ...sleep, durationMs: BigInt(sleep.durationMs) },
          }),
          { ...fields, stepSeq: sleep.seq },
        );
      },
      recordThrottle: async (throttle) => {
        const ack = await deliver(
          (requestId) => ({ case: "throttle", value: { requestId, ...lease, ...throttle } }),
          { ...fields, stepSeq: throttle.seq },
        );
        return Number(ack.waitMs);
      },
      recordWait: async (wait) => {
        await deliver(
          (requestId) => ({
            case: "waitForEvent",
            value: { requestId, ...lease, ...wait, timeoutMs: BigInt(wait.timeoutMs) },
          }),
          { ...fields, stepSeq: wait.seq },
        );
      },
      stop: (reason) => {
        controller.abort(reason);
      },
    });
    const started = performance.now();
    try {
      this.#logger.debug({ ...fields, recordedSteps: journal.length }, "run started");
      const input = task.input === undefined ? null : toJson(ValueSchema, task.input);
      // The input is whatever JSON the run was triggered with; workflow() documents that
      // its type is not checked at runtime.
      const result = await workflow.run(ctx, input as never);
      const output = toStoredJson(result, "the workflow's output");
      signal.throwIfAborted();
      await deliver(
        (requestId) => ({
          case: "completion",
          value: { requestId, ...lease, output: fromJson(ValueSchema, output) },
        }),
        fields,
      );
      this.#logger.info(fields, "run completed");
    } catch (error) {
      if (isRunStop(error) || error instanceof StepFailedError || signal.aborted) {
        this.#logStop(signal.aborted ? signal.reason : error, fields);
        return;
      }
      if (error instanceof StepMismatchError) {
        this.#logStop(error, fields);
        return;
      }
      // Thrown by workflow code outside any step: charged to the step it was about to run,
      // so it is retried and bounded like a step failure instead of looping forever.
      try {
        const retryable = !(error instanceof NonRetryableError);
        await recordFailure({
          seq: ctx.nextSeq,
          name: OUTSIDE_A_STEP,
          error: describe(error),
          retryable,
          maxAttempts: DEFAULT_MAX_ATTEMPTS,
          durationMs: Math.round(performance.now() - started),
        });
        this.#logStop(new StepFailedError(OUTSIDE_A_STEP, retryable, { cause: error }), fields);
      } catch (reportError) {
        this.#logStop(reportError, fields);
      }
    }
  }

  #logStop(error: unknown, fields: Record<string, unknown>): void {
    if (error instanceof RunSleepingError) {
      this.#logger.info({ ...fields, sleepMs: error.durationMs }, "run sleeping");
    } else if (error instanceof RunThrottledError) {
      this.#logger.info(
        { ...fields, rateLimit: error.key, waitMs: error.waitMs },
        "run waiting for a rate limit",
      );
    } else if (error instanceof RunWaitingError) {
      this.#logger.info({ ...fields, event: error.event }, "run waiting for an event");
    } else if (error instanceof LeaseLostError && error.afterResend) {
      this.#logger.info(
        fields,
        "lease lost after a resend; the first copy, sent before the connection dropped, may have been applied",
      );
    } else if (error instanceof StepFailedError) {
      const cause = error.cause instanceof Error ? error.cause : undefined;
      this.#logger.warn(
        { ...fields, step: error.step, retryable: error.retryable, err: cause },
        error.message,
      );
    } else if (isRunStop(error)) {
      this.#logger.warn({ ...fields, code: error.code }, "run stopped on this worker");
    } else if (error instanceof StepMismatchError) {
      this.#logger.error({ ...fields, err: error }, "run stopped: step does not match the journal");
    } else {
      // The failure could not be reported (the engine refused it): the lease expires and
      // the run is tried again, bounded by the engine's lease-expiry cap.
      this.#logger.error(
        { ...fields, err: error },
        "run stopped: its failure could not be recorded",
      );
    }
  }

  /** Sends a request for `run` until it is acknowledged, counting it as in flight meanwhile. */
  async #deliver(
    build: (requestId: bigint) => RequestKind,
    signal: AbortSignal,
    fields: Record<string, unknown>,
    run: ActiveRun,
  ): Promise<Ack> {
    run.inFlight += 1;
    try {
      return await this.#sendUntilAcked(build, signal, fields);
    } finally {
      run.inFlight -= 1;
    }
  }

  /**
   * Sends a request until it is acknowledged, resending with backoff across disconnects and
   * retryable failures, and returns the ack. Throws on a non-retryable failure, or when the
   * run's signal aborts.
   */
  async #sendUntilAcked(
    build: (requestId: bigint) => RequestKind,
    signal: AbortSignal,
    fields: Record<string, unknown>,
  ): Promise<Ack> {
    let resent = false;
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) await sleep(backoffDelay(attempt - 1, this.#backoff), signal);
      const connection = await this.#awaitConnection(signal);
      const requestId = this.#nextRequestId++;
      let reply: Reply;
      try {
        reply = await abortable(connection.request(requestId, build(requestId)), signal);
      } catch (error) {
        if (!(error instanceof DisconnectedError)) throw error;
        resent = true;
        continue;
      }
      if (reply.case === "ack") return reply.value;
      if (reply.case === "heartbeatAck") {
        throw new Error("the engine answered a request with a heartbeat ack");
      }
      if (!reply.value.retryable) throw errorFor(reply.value, resent);
      this.#logger.warn({ ...fields, code: reply.value.code }, "request failed; resending");
    }
  }

  async #awaitConnection(signal: AbortSignal): Promise<Connection> {
    for (;;) {
      const connection = this.#connection;
      if (connection !== undefined) return connection;
      await abortable(this.#connectionChanged.promise, signal);
    }
  }
}

function errorFor(failure: Failure, resent: boolean): Error {
  switch (failure.code) {
    case "LEASE_LOST":
      return new LeaseLostError(resent);
    case "STEP_MISMATCH":
      return new StepMismatchError(failure.message);
    default:
      return new RequestFailedError(failure.code, failure.message, failure.retryable);
  }
}
