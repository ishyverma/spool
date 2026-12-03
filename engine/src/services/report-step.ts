import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import type { JsonValue } from "../domain/json.js";
import { llmCostUsd, type LlmPrices, type LlmUsage } from "../domain/llm.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { markRunRunning } from "../store/runs.js";
import { insertStep, journalPosition, type LlmRecord } from "../store/steps.js";
import { extendLease, lockLeasedTask, recordProgress } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface ReportStepCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
  /** Set when the step was a model call (ctx.llm). */
  readonly llm?: LlmUsage;
}

export interface ReportStepDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** A report also renews the lease by this much. */
  readonly leaseMs: number;
  /** Prices ctx.llm steps. */
  readonly llmPrices: LlmPrices;
}

/**
 * Records one finished step. Fencing, the journal append, the run's move to running and
 * the lease extension commit together (invariant 3), so a step is never recorded for a
 * worker that lost its lease, and never lost after it was acknowledged.
 *
 * Idempotent: a repeat of a recorded step under the same name changes nothing and is
 * acknowledged with `recorded: false`, so a worker can retry after a lost reply.
 */
export async function reportStep(
  deps: ReportStepDeps,
  command: ReportStepCommand,
): Promise<{ readonly recorded: boolean }> {
  const llm: LlmRecord | undefined =
    command.llm === undefined
      ? undefined
      : { ...command.llm, costUsd: llmCostUsd(deps.llmPrices, command.llm) };
  let result: { readonly recorded: boolean };
  try {
    result = await withTransaction(deps.sql, async (tx) => {
      const locked = await lockLeasedTask(tx, {
        taskId: command.taskId,
        owner: command.workerId,
        attempt: command.attempt,
      });
      if (locked === undefined) throw new LeaseLostError();
      const { runId } = locked;

      const position = await journalPosition(tx, runId, command.seq);
      const outcome = classifyStepReport(position, command);
      switch (outcome.kind) {
        case "mismatch":
          throw new StepMismatchError(command.seq);
        case "gap":
          throw new InvalidArgumentError(
            `seq ${String(command.seq)} skips ahead: expected step ${String(outcome.expected)}`,
          );
        case "too_many_steps":
          throw new InvalidArgumentError(
            `a run may record at most ${String(MAX_STEPS_PER_RUN)} steps`,
          );
        case "duplicate":
          await extendLease(tx, command.taskId, deps.leaseMs);
          return { recorded: false };
        case "record":
          await insertStep(tx, {
            runId,
            seq: command.seq,
            name: command.name,
            output: command.output,
            durationMs: command.durationMs,
            ...(llm === undefined ? { kind: "run" } : { kind: "llm", llm }),
          });
          await markRunRunning(tx, runId);
          await recordProgress(tx, command.taskId, deps.leaseMs);
          return { recorded: true };
      }
    });
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
  // After the commit, and only for the copy that recorded the step: a resent report or a
  // rolled-back one counts nothing, so the totals match the steps table.
  if (result.recorded && llm !== undefined) countLlmUsage(deps.metrics, llm);
  return result;
}

function countLlmUsage(metrics: EngineMetrics, llm: LlmRecord): void {
  metrics.llmTokens.inc({ model: llm.model, direction: "input" }, llm.inputTokens);
  metrics.llmTokens.inc({ model: llm.model, direction: "output" }, llm.outputTokens);
  if (llm.costUsd !== undefined) metrics.llmCostUsd.inc({ model: llm.model }, llm.costUsd);
}
