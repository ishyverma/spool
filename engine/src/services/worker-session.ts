import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { DatabaseUnavailableError, InvalidArgumentError } from "../domain/errors.js";
import type { JsonValue } from "../domain/json.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { TokenRelay } from "./live-tokens.js";
import type { RunTracer } from "../observability/tracing.js";
import { isDatabaseUnavailable } from "../store/errors.js";
import { MAX_CLAIM_BATCH, renewLeases } from "../store/tasks.js";
import {
  claimTasksForWorker,
  type TaskAssignment,
  type TenantTurns,
  type WorkerClaim,
} from "./claim-tasks.js";
import { completeTask } from "./complete-task.js";
import { failStep, type FailStepOutcome } from "./fail-step.js";
import type { ReportStepCommand } from "./report-step.js";
import type { TaskNotifier } from "./notifier.js";
import type { Wakeups } from "./wakeups.js";
import { sleepRun } from "./sleep-run.js";
import { throttleStep, type ThrottleOutcome } from "./throttle-step.js";
import { waitForEvent, type WaitOutcome } from "./wait-for-event.js";
import type { LlmPrices, LlmUsage } from "../domain/llm.js";
import type { RetryPolicy } from "../domain/retry.js";
import type { StepError } from "../store/steps.js";

/** Most tasks a worker may have asked for and not yet received. */
export const MAX_OUTSTANDING_PULL = MAX_CLAIM_BATCH;

export interface WorkerIdentity {
  readonly workerId: string;
  readonly queue: string;
  readonly workflows: readonly string[];
}

export interface WorkerSessionDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly logger: Logger;
  readonly leaseMs: number;
  /** How often to look for work while the worker has free slots and none was found. */
  readonly pollIntervalMs: number;
  /** When a failed step runs again. */
  readonly retry: RetryPolicy;
  /** Prices ctx.llm steps. */
  readonly llmPrices: LlmPrices;
  /** Where idle streams wait for a LISTEN notification, or the poll interval at most. */
  readonly wakeups: Wakeups;
  /** Where each queue's round-robin across tenants stands on this engine. */
  readonly turns: TenantTurns;
  /** Announces tasks this session made claimable (a wait that found its event). */
  readonly notifier: TaskNotifier;
  /** Forwards ctx.llm tokens to the run's live viewers on any engine; none in some tests. */
  readonly relay?: TokenRelay;
  /** Records step reports, grouped with other streams' reports into shared transactions. */
  readonly stepReports: {
    submit(command: ReportStepCommand): Promise<{ readonly recorded: boolean }>;
  };
}

export interface LeaseRef {
  readonly taskId: string;
  readonly attempt: number;
}

export interface StepReport extends LeaseRef {
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
  readonly llm?: LlmUsage;
}

export interface LiveTokenReport extends LeaseRef {
  readonly seq: number;
  readonly text: string;
}

export interface StepFailureReport extends LeaseRef {
  readonly seq: number;
  readonly name: string;
  readonly error: StepError;
  readonly retryable: boolean;
  readonly maxAttempts: number;
  readonly durationMs: number;
}

export interface SleepRequest extends LeaseRef {
  readonly seq: number;
  readonly name: string;
  readonly durationMs: number;
}

export interface EventWaitRequest extends LeaseRef {
  readonly seq: number;
  readonly name: string;
  readonly eventName: string;
  readonly match: JsonValue;
  readonly timeoutMs: number;
}

export interface ThrottleRequest extends LeaseRef {
  readonly seq: number;
  readonly name: string;
  readonly key: string;
  readonly cost: number;
}

export interface Completion extends LeaseRef {
  readonly output: JsonValue;
}

/**
 * One connected worker. Holds only what the stream itself needs (how many tasks the
 * worker asked for); every lease and result lives in Postgres, so the session can vanish
 * at any moment and the worker can carry on through another engine (invariant 5).
 */
export class WorkerSession {
  #wanted: number;
  /**
   * The tasks delivered on this stream lately, by task id, with their run and attempt: live
   * tokens are accepted only for one of them (D114). Bounded by keeping the latest
   * deliveries; a worker runs at most MAX_OUTSTANDING_PULL tasks at once, so this keeps
   * every task it can still be running.
   */
  readonly #delivered = new Map<string, { readonly runId: string; readonly attempt: number }>();
  #pulled: (() => void) | undefined;

  constructor(
    private readonly deps: WorkerSessionDeps,
    readonly identity: WorkerIdentity,
    initialPull: number,
  ) {
    this.#wanted = 0;
    if (initialPull > 0) this.pull(initialPull);
  }

  /** Tasks asked for and not yet delivered. */
  get wanted(): number {
    return this.#wanted;
  }

  /** The worker freed `count` more slots. */
  pull(count: number): void {
    if (!Number.isInteger(count) || count < 1) {
      throw new InvalidArgumentError("pull count must be a positive integer");
    }
    if (this.#wanted + count > MAX_OUTSTANDING_PULL) {
      throw new InvalidArgumentError(
        `at most ${String(MAX_OUTSTANDING_PULL)} tasks may be pulled and not yet received`,
      );
    }
    this.#wanted += count;
    this.#pulled?.();
  }

  /**
   * Claims tasks while the worker has asked for them and hands each to `deliver`, until
   * `signal` aborts. Never claims more than the worker asked for (invariant 9). Tasks
   * claimed by a claim already in flight when the signal aborts are still delivered, so
   * nothing is leased that the worker did not receive while the stream is open.
   */
  async dispatch(signal: AbortSignal, deliver: (task: TaskAssignment) => boolean): Promise<void> {
    const { sql, logger, leaseMs, pollIntervalMs, wakeups, turns, metrics } = this.deps;
    const { queue } = this.identity;
    while (!signal.aborted) {
      if (this.#wanted === 0) {
        await this.#untilPulled(signal);
        continue;
      }
      let claim: WorkerClaim;
      const asked = this.#wanted;
      const endClaimTimer = metrics.claimDuration.startTimer();
      try {
        claim = await claimTasksForWorker(
          sql,
          { ...this.identity, maxTasks: asked, after: turns.after(queue) },
          leaseMs,
        );
        endClaimTimer();
      } catch (error) {
        if (isDatabaseUnavailable(error))
          logger.warn({ err: error }, "claim failed: database unavailable");
        else logger.error({ err: error }, "claim failed");
        await pause(pollIntervalMs, signal);
        continue;
      }
      turns.advance(queue, claim.lastTenant);
      const { tasks } = claim;
      for (const task of tasks) {
        this.#wanted--;
        // A clamp: run_after and the claim share the database clock, but a task made due
        // by the claim's own statement time can read a hair negative.
        metrics.scheduleLag.observe({ queue }, Math.max(0, task.waitedMs) / 1000);
        const log = { runId: task.runId, taskId: task.taskId, attempt: task.attempt };
        if (deliver(task)) {
          this.#remember(task);
          logger.debug({ ...log, workerId: this.identity.workerId }, "task sent");
        }
        // The stream closed under us: the lease expires and another worker gets the task.
        else logger.info(log, "claimed task could not be sent; its lease will expire");
      }
      // A full claim may have left more behind: pass the wake on to another idle stream.
      if (tasks.length === asked) wakeups.notify(queue);
      // Nothing to claim from any tenant: wait for a notification that work arrived, or the
      // poll interval. An empty claim that left tenants unseen goes on to the next ones.
      if (tasks.length === 0 && claim.sawEveryTenant) {
        await wakeups.wait(queue, pollIntervalMs, signal);
      }
    }
  }

  #remember(task: TaskAssignment): void {
    this.#delivered.delete(task.taskId);
    this.#delivered.set(task.taskId, { runId: task.runId, attempt: task.attempt });
    if (this.#delivered.size > 2 * MAX_OUTSTANDING_PULL) {
      const oldest = this.#delivered.keys().next();
      if (oldest.done !== true) this.#delivered.delete(oldest.value);
    }
  }

  /**
   * Passes a model call's text on to the run's live viewers, if any. Dropped when this
   * stream was not given the task at that attempt; no database work either way.
   */
  liveTokens(tokens: LiveTokenReport): void {
    const held = this.#delivered.get(tokens.taskId);
    if (held?.attempt !== tokens.attempt) return;
    this.deps.relay?.forward({ runId: held.runId, seq: tokens.seq, text: tokens.text });
  }

  reportStep(report: StepReport): Promise<{ readonly recorded: boolean }> {
    return this.deps.stepReports.submit({ ...report, workerId: this.identity.workerId });
  }

  failStep(failure: StepFailureReport): Promise<FailStepOutcome> {
    return failStep(this.#leaseEnding, { ...failure, workerId: this.identity.workerId });
  }

  sleep(request: SleepRequest): Promise<void> {
    return sleepRun(this.#leaseEnding, { ...request, workerId: this.identity.workerId });
  }

  /** Takes a rate limit's token before a step; a wait over 0 means the run parked. */
  throttle(request: ThrottleRequest): Promise<ThrottleOutcome> {
    return throttleStep(this.#leaseEnding, { ...request, workerId: this.identity.workerId });
  }

  async waitForEvent(request: EventWaitRequest): Promise<WaitOutcome> {
    const outcome = await waitForEvent(this.#leaseEnding, {
      ...request,
      workerId: this.identity.workerId,
    });
    // The event had arrived: the run's task is back in the queue, claimable now.
    if (outcome === "received") this.deps.notifier.claimable(this.identity.queue);
    return outcome;
  }

  async complete(completion: Completion): Promise<void> {
    await completeTask(this.#leaseEnding, { ...completion, workerId: this.identity.workerId });
  }

  /**
   * The dependencies of the calls that end a lease: a lease ending on a run with a
   * concurrency key frees a slot under its limit, which can make that queue claimable.
   */
  get #leaseEnding() {
    return {
      ...this.deps,
      slotFreed: (queue: string) => {
        this.deps.notifier.claimable(queue);
      },
    };
  }

  /** Renews the leases this worker still holds; returns the ones it no longer holds. */
  async heartbeat(leases: readonly LeaseRef[]): Promise<LeaseRef[]> {
    let renewed: Set<string>;
    try {
      renewed = new Set(
        await renewLeases(this.deps.sql, this.identity.workerId, leases, this.deps.leaseMs),
      );
    } catch (error) {
      if (isDatabaseUnavailable(error)) throw new DatabaseUnavailableError({ cause: error });
      throw error;
    }
    return leases.filter((lease) => !renewed.has(lease.taskId));
  }

  #untilPulled(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        this.#pulled = undefined;
        resolve();
      };
      this.#pulled = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

/** Waits, returning early (without throwing) when the signal aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // Aborted: the caller's loop checks the signal.
  }
}
