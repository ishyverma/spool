import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ConnectRouter, HandlerContext } from "@connectrpc/connect";
import {
  WorkerService,
  type ConnectRequest,
  type ConnectResponseSchema,
  type Hello,
} from "@spool/proto/spool/v1/workers_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import {
  InvalidArgumentError,
  LeaseLostError,
  StepMismatchError,
  TooManyStreamsError,
} from "../domain/errors.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { TokenRelay } from "../services/live-tokens.js";
import type { RunTracer } from "../observability/tracing.js";
import { TenantTurns, type TaskAssignment } from "../services/claim-tasks.js";
import { GroupCommit } from "../services/group-commit.js";
import type { TaskNotifier } from "../services/notifier.js";
import type { Wakeups } from "../services/wakeups.js";
import { reportSteps, type ReportStepCommand } from "../services/report-step.js";
import {
  WorkerSession,
  type LeaseRef,
  type WorkerSessionDeps,
} from "../services/worker-session.js";
import { MAX_CLAIM_BATCH } from "../store/tasks.js";
import { Channel } from "./channel.js";
import { toConnectError, toFailure } from "./errors.js";
import {
  jsonAsValue,
  jsonObject,
  name,
  parseOrThrow,
  payload,
  text,
  valueAsJson,
} from "./validation.js";
import { MAX_STEP_ATTEMPTS, type RetryPolicy } from "../domain/retry.js";
import { MAX_LLM_TOKENS, type LlmPrices } from "../domain/llm.js";
import { MAX_SLEEP_MS } from "../domain/sleep.js";

type Response = MessageInitShape<typeof ConnectResponseSchema>;
type Request = ConnectRequest["kind"];

/**
 * Requests one stream may have in progress. A worker runs at most 1,000 runs, each with one
 * request at a time, plus a heartbeat; past this the stream stops reading until one ends.
 */
const MAX_REQUESTS_IN_FLIGHT = 1024;

/** More workflows than any worker plausibly runs; bounds the claim query's array. */
const MAX_WORKFLOWS_PER_WORKER = 256;
/** Postgres bigint: larger task ids cannot exist and would fail the cast. */
const MAX_TASK_ID = 2n ** 63n - 1n;

const taskId = z.bigint().min(1n).max(MAX_TASK_ID).transform(String);
const attempt = z.number().int().min(1);

const helloSchema = z.object({
  workerId: name,
  workflows: z.array(name).min(1).max(MAX_WORKFLOWS_PER_WORKER),
  queue: name.default("default"),
  pull: z.number().int().min(0),
});

const tokens = z.number().int().min(0).max(MAX_LLM_TOKENS);

const stepSchema = z.object({
  taskId,
  attempt,
  seq: z.number().int().min(0),
  name,
  output: payload,
  durationMs: z.number().int().min(0),
  llm: z.object({ model: name, inputTokens: tokens, outputTokens: tokens }).optional(),
});

const sleepSchema = z.object({
  taskId,
  attempt,
  seq: z.number().int().min(0),
  name,
  durationMs: z.bigint().min(0n).max(BigInt(MAX_SLEEP_MS)).transform(Number),
});

/** Far above any real request cost; keeps the value a plain int. */
const MAX_THROTTLE_COST = 1_000_000;

const throttleSchema = z.object({
  taskId,
  attempt,
  seq: z.number().int().min(0),
  name,
  key: name,
  cost: z.number().int().min(1).max(MAX_THROTTLE_COST),
});

/** A wait's match is a filter, not data: 16 KiB is ample and bounds the waits row. */
const MAX_MATCH_BYTES = 16 * 1024;

const waitForEventSchema = z.object({
  taskId,
  attempt,
  seq: z.number().int().min(0),
  name,
  eventName: name,
  match: jsonObject(MAX_MATCH_BYTES),
  timeoutMs: z.bigint().min(0n).max(BigInt(MAX_SLEEP_MS)).transform(Number),
});

const completionSchema = z.object({ taskId, attempt, output: payload });

/** Error messages are for people reading a failed run; 4 KiB is plenty and bounds the row. */
const MAX_ERROR_MESSAGE = 4096;

const stepFailureSchema = z.object({
  taskId,
  attempt,
  seq: z.number().int().min(0),
  name,
  error: z.object({ type: text(128), message: text(MAX_ERROR_MESSAGE) }),
  retryable: z.boolean(),
  maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS),
  durationMs: z.number().int().min(0),
});

const llmTokensSchema = z.object({
  taskId,
  attempt: z.number().int().min(1),
  seq: z.number().int().min(0),
  text: z.string().max(64 * 1024),
});

const heartbeatSchema = z.object({
  leases: z.array(z.object({ taskId, attempt })).max(MAX_CLAIM_BATCH),
});

export interface WorkerServiceDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly logger: Logger;
  readonly leaseMs: number;
  readonly pollIntervalMs: number;
  /** When a failed step runs again. */
  readonly retry: RetryPolicy;
  /** Aborted when the engine shuts down: every stream stops claiming and ends. */
  readonly stopping: AbortSignal;
  /** The server closes a connection silent for this long; heartbeats must come more often. */
  readonly idleTimeoutMs: number;
  /** Streams this engine serves at once; each one may poll the database. */
  readonly maxWorkerStreams: number;
  /** Prices ctx.llm steps. */
  readonly llmPrices: LlmPrices;
  /** Step reports per transaction, and transactions in progress at once (D94). */
  readonly groupCommit: { readonly maxBatch: number; readonly maxFlushes: number };
  /** Where idle streams wait for work (D95). */
  readonly wakeups: Wakeups;
  /** Announces tasks a stream's request made claimable (D98). */
  readonly notifier: TaskNotifier;
  /** Forwards ctx.llm tokens to live viewers (D114); none in some tests. */
  readonly relay?: TokenRelay;
}

function taskMessage(task: TaskAssignment): Response {
  return {
    kind: {
      case: "task",
      value: {
        taskId: BigInt(task.taskId),
        runId: task.runId,
        tenantId: task.tenantId,
        workflow: task.workflow,
        attempt: task.attempt,
        input: jsonAsValue(task.input),
        journal: task.journal.map((entry) => ({
          seq: entry.seq,
          name: entry.name,
          output: jsonAsValue(entry.output),
        })),
      },
    },
  };
}

function leaseMessage(lease: LeaseRef) {
  return { taskId: BigInt(lease.taskId), attempt: lease.attempt };
}

/** What each stream needs: the service's settings and the engine's shared step batcher. */
type SessionServiceDeps = WorkerServiceDeps & Pick<WorkerSessionDeps, "stepReports" | "turns">;

export function registerWorkerService(router: ConnectRouter, serviceDeps: WorkerServiceDeps): void {
  // One per engine, shared by every stream, so reports from all workers share transactions.
  const stepReports = new GroupCommit(
    (commands: readonly ReportStepCommand[]) => reportSteps(serviceDeps, commands),
    { ...serviceDeps.groupCommit, key: (command) => command.taskId },
  );
  // One round-robin position per queue for the whole engine, so its streams take turns
  // across tenants together rather than each starting from the first tenant.
  const deps: SessionServiceDeps = { ...serviceDeps, stepReports, turns: new TenantTurns() };
  // Bounds the database polling and memory one engine takes on for workers, whoever holds
  // the API key. Counted per engine process, which is the unit that runs out.
  let openStreams = 0;
  router.service(WorkerService, {
    async *connect(requests, context) {
      if (openStreams >= deps.maxWorkerStreams) {
        deps.logger.warn({ limit: deps.maxWorkerStreams }, "worker stream refused: at the limit");
        throw toConnectError(
          new TooManyStreamsError(deps.maxWorkerStreams),
          deps.logger,
          "Connect",
        );
      }
      openStreams += 1;
      try {
        yield* serve(deps, requests, context);
      } catch (error) {
        // The worker vanished (killed, or its connection dropped) and reading its next
        // message failed. Nobody is left to answer, and serve() logged the disconnect: a
        // dying worker is routine, not an engine fault to log as an error.
        if (context.signal.aborted) return;
        throw toConnectError(error, deps.logger, "Connect");
      } finally {
        openStreams -= 1;
      }
    },
  });
}

/**
 * One worker stream. Two producers feed the outgoing side: the session's dispatcher,
 * which pushes tasks as the worker pulls them, and the request reader, which answers each
 * request in order. The stream ends when the worker half-closes or disconnects, or when
 * the engine stops; either way the dispatcher stops first and the request in progress
 * finishes, so nothing is claimed or committed that the worker is not told about while
 * the connection is up.
 */
async function* serve(
  deps: SessionServiceDeps,
  requests: AsyncIterable<ConnectRequest>,
  context: HandlerContext,
): AsyncGenerator<Response> {
  const iterator = requests[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done === true) return;
  if (first.value.kind.case !== "hello") {
    throw new InvalidArgumentError("the first message must be a hello");
  }
  const session = openSession(deps, first.value.kind.value);
  const log = deps.logger.child({ workerId: session.identity.workerId });
  log.info(
    { workflows: session.identity.workflows, queue: session.identity.queue },
    "worker connected",
  );

  const outbox = new Channel<Response>();
  const readerDone = new AbortController();
  const closing = AbortSignal.any([context.signal, deps.stopping, readerDone.signal]);
  // Requests being answered. Never rejects: each one's outcome is handled where it is added.
  const inFlight = new Set<Promise<void>>();

  outbox.push({
    kind: {
      case: "ready",
      value: { leaseMs: deps.leaseMs, heartbeatIntervalMs: heartbeatInterval(deps) },
    },
  });
  const dispatcher = session.dispatch(closing, (task) => outbox.push(taskMessage(task)));

  let protocolError: Error | undefined;
  /** A broken protocol (a second hello, an empty message, a bad pull) ends the stream. */
  const breakProtocol = (error: unknown) => {
    protocolError ??= error instanceof Error ? error : new Error(String(error));
    outbox.close(protocolError);
    readerDone.abort();
  };
  const reader = (async () => {
    while (protocolError === undefined) {
      // Bounded, so one stream cannot have unlimited work in progress in the engine.
      if (inFlight.size >= MAX_REQUESTS_IN_FLIGHT) await Promise.race(inFlight);
      const next = await iterator.next();
      if (next.done === true) return;
      // Answered concurrently: replies carry their request id, and the SDK never sends a
      // run's next request before the previous one is answered, so a run's order holds
      // while a slow request on one run no longer delays every other run on the stream.
      // Pulls take effect here, in order: answer() applies them before its first await.
      const handled: Promise<void> = answer(session, next.value.kind, log).then((reply) => {
        if (reply !== undefined) outbox.push(reply);
      }, breakProtocol);
      inFlight.add(handled);
      void handled.finally(() => inFlight.delete(handled));
    }
  })();
  reader.then(
    () => {
      readerDone.abort();
    },
    (error: unknown) => {
      // A protocol violation or a broken connection: end the stream with that error.
      outbox.close(error instanceof Error ? error : new Error(String(error)));
      readerDone.abort();
    },
  );
  // Ends the stream gracefully once claiming has stopped and the answers in progress are sent.
  const finish = () => {
    void Promise.allSettled([dispatcher, ...inFlight]).then(() => {
      outbox.close();
    });
  };
  if (closing.aborted) finish();
  else closing.addEventListener("abort", finish, { once: true });

  try {
    yield* outbox;
  } finally {
    readerDone.abort();
    await dispatcher;
    log.info({ reason: closeReason(context.signal, deps.stopping) }, "worker disconnected");
  }
}

/**
 * How often the worker must heartbeat. Three per lease, so a lease survives two lost
 * heartbeats; and three per idle timeout, because heartbeats are also what keeps an idle
 * stream open: the server closes a silent connection, and HTTP/2 PINGs do not count as
 * traffic for Node's idle timer.
 */
function heartbeatInterval(deps: WorkerServiceDeps): number {
  return Math.max(1, Math.floor(Math.min(deps.leaseMs, deps.idleTimeoutMs) / 3));
}

function closeReason(client: AbortSignal, stopping: AbortSignal): string {
  if (stopping.aborted) return "engine stopping";
  if (client.aborted) return "connection closed";
  return "worker finished";
}

function openSession(deps: SessionServiceDeps, hello: Hello): WorkerSession {
  const parsed = parseOrThrow(helloSchema, {
    workerId: hello.workerId,
    workflows: hello.workflows,
    queue: hello.queue,
    pull: hello.pull,
  });
  return new WorkerSession(
    deps,
    { workerId: parsed.workerId, queue: parsed.queue, workflows: parsed.workflows },
    parsed.pull,
  );
}

/**
 * Answers one request. Problems with a single request become a Failure and the stream
 * goes on; breaking the protocol itself (a second hello, an empty message, a bad pull)
 * throws and ends the stream.
 */
async function answer(
  session: WorkerSession,
  request: Request,
  log: Logger,
): Promise<Response | undefined> {
  switch (request.case) {
    case "hello":
      throw new InvalidArgumentError("hello may only be sent once, first");
    case undefined:
      throw new InvalidArgumentError("message has no kind set");
    case "pull":
      session.pull(request.value.count);
      return undefined;
    case "llmTokens": {
      // Not answered: live text is best effort. A malformed message is dropped, not fatal.
      const parsed = llmTokensSchema.safeParse(request.value);
      if (parsed.success) session.liveTokens(parsed.data);
      return undefined;
    }
    case "step": {
      const { requestId } = request.value;
      const context = { taskId: String(request.value.taskId), stepSeq: request.value.seq };
      try {
        const { llm, ...step } = parseOrThrow(stepSchema, {
          ...request.value,
          output: valueAsJson(request.value.output, "output"),
        });
        const { recorded } = await session.reportStep(llm === undefined ? step : { ...step, llm });
        return { kind: { case: "ack", value: { requestId, recorded } } };
      } catch (error) {
        return failure(requestId, error, log.child(context), "StepReport");
      }
    }
    case "stepFailure": {
      const { requestId } = request.value;
      const context = { taskId: String(request.value.taskId), stepSeq: request.value.seq };
      try {
        const failure = parseOrThrow(stepFailureSchema, {
          ...request.value,
          error: {
            type: request.value.error?.type ?? "",
            message: request.value.error?.message ?? "",
          },
        });
        const outcome = await session.failStep(failure);
        const fields = { ...context, step: failure.name, error: failure.error.type };
        if (outcome.kind === "retry")
          log.info({ ...fields, retryInMs: outcome.delayMs }, "step failed; retrying later");
        else log.warn({ ...fields, reason: outcome.reason }, "step failed; run failed");
        return { kind: { case: "ack", value: { requestId, recorded: true } } };
      } catch (error) {
        return failure(requestId, error, log.child(context), "StepFailure");
      }
    }
    case "sleep": {
      const { requestId } = request.value;
      const context = { taskId: String(request.value.taskId), stepSeq: request.value.seq };
      try {
        const sleep = parseOrThrow(sleepSchema, request.value);
        await session.sleep(sleep);
        log.debug({ ...context, sleepMs: sleep.durationMs }, "run sleeping");
        return { kind: { case: "ack", value: { requestId, recorded: true } } };
      } catch (error) {
        return failure(requestId, error, log.child(context), "Sleep");
      }
    }
    case "throttle": {
      const { requestId } = request.value;
      const context = { taskId: String(request.value.taskId), stepSeq: request.value.seq };
      try {
        const throttle = parseOrThrow(throttleSchema, request.value);
        const { waitMs } = await session.throttle(throttle);
        if (waitMs > 0)
          log.debug({ ...context, key: throttle.key, waitMs }, "run waiting for a rate limit");
        return {
          kind: { case: "ack", value: { requestId, recorded: true, waitMs: BigInt(waitMs) } },
        };
      } catch (error) {
        return failure(requestId, error, log.child(context), "Throttle");
      }
    }
    case "waitForEvent": {
      const { requestId } = request.value;
      const context = { taskId: String(request.value.taskId), stepSeq: request.value.seq };
      try {
        const wait = parseOrThrow(waitForEventSchema, request.value);
        const outcome = await session.waitForEvent(wait);
        log.debug({ ...context, event: wait.eventName, outcome }, "run waiting for an event");
        return { kind: { case: "ack", value: { requestId, recorded: true } } };
      } catch (error) {
        return failure(requestId, error, log.child(context), "WaitForEvent");
      }
    }
    case "completion": {
      const { requestId } = request.value;
      try {
        const completion = parseOrThrow(completionSchema, {
          ...request.value,
          output: valueAsJson(request.value.output, "output"),
        });
        await session.complete(completion);
        return { kind: { case: "ack", value: { requestId, recorded: true } } };
      } catch (error) {
        return failure(requestId, error, log, "Completion");
      }
    }
    case "heartbeat": {
      const { requestId } = request.value;
      try {
        const { leases } = parseOrThrow(heartbeatSchema, { leases: request.value.leases });
        const lost = await session.heartbeat(leases);
        return {
          kind: { case: "heartbeatAck", value: { requestId, lost: lost.map(leaseMessage) } },
        };
      } catch (error) {
        return failure(requestId, error, log, "Heartbeat");
      }
    }
  }
}

function failure(requestId: bigint, error: unknown, log: Logger, procedure: string): Response {
  // Expected whenever a worker stalls or dies; a steady stream means leases are too short.
  if (error instanceof LeaseLostError) log.warn("stale request rejected: lease lost");
  // A deploy changed a workflow under a running run: an operator must act.
  if (error instanceof StepMismatchError) log.error("step does not match the journal");
  return { kind: { case: "failure", value: { requestId, ...toFailure(error, log, procedure) } } };
}
