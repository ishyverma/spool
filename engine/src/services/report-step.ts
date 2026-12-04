import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import type { JsonValue } from "../domain/json.js";
import { llmCostUsd, type LlmPrices, type LlmUsage } from "../domain/llm.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import { markRunsRunning } from "../store/runs.js";
import { insertSteps, journalPositions, type LlmRecord, type NewStep } from "../store/steps.js";
import { lockLeasedTasks, renewAfterReports } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import type { ItemOutcome } from "./group-commit.js";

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
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  /** A report also renews the lease by this much. */
  readonly leaseMs: number;
  /** Prices ctx.llm steps. */
  readonly llmPrices: LlmPrices;
}

/** One report's result inside a batch: recorded, a repeat, or a reason it was refused. */
export type ReportOutcome = ItemOutcome<{ readonly recorded: boolean }>;

/**
 * Records a batch of finished steps in one transaction (group commit; D94). Every report is
 * judged on its own, exactly as a lone report would be: fenced on its lease, then classified
 * against its run's journal. One report's refusal (a lost lease, a renamed step, a gap)
 * never fails the others; a failure of the transaction itself fails them all, and the
 * worker resends. Fencing, the journal appends, the runs' moves to running and the lease
 * renewals commit together (invariant 3), with about five statements for the whole batch.
 *
 * Each report in the batch must be for a different task: two reports of one run would race
 * on its journal position. The batcher guarantees it.
 */
export async function reportSteps(
  deps: ReportStepDeps,
  commands: readonly ReportStepCommand[],
): Promise<ReportOutcome[]> {
  if (new Set(commands.map((c) => c.taskId)).size !== commands.length) {
    throw new Error("a batch of step reports must have at most one report per task");
  }
  const llms: (LlmRecord | undefined)[] = commands.map((c) =>
    c.llm === undefined ? undefined : { ...c.llm, costUsd: llmCostUsd(deps.llmPrices, c.llm) },
  );
  // Each report's run, from its lease, for the step duration metric and its span.
  const runs: ({ runId: string; tenantId: string; workflow: string } | undefined)[] = commands.map(
    () => undefined,
  );
  const outcomes = await withTransaction(deps.sql, async (tx): Promise<ReportOutcome[]> => {
    const locked = await lockLeasedTasks(
      tx,
      commands.map((c) => ({ taskId: c.taskId, owner: c.workerId, attempt: c.attempt })),
    );
    const held = commands.flatMap((command, index) => {
      const lease = locked.get(command.taskId);
      if (lease === undefined) return [];
      runs[index] = { runId: lease.runId, tenantId: lease.tenantId, workflow: lease.workflow };
      return [{ index, command, runId: lease.runId }];
    });
    const positions = await journalPositions(
      tx,
      held.map((h) => ({ runId: h.runId, seq: h.command.seq })),
    );

    const results: ReportOutcome[] = commands.map(() => ({
      ok: false,
      error: new LeaseLostError(),
    }));
    const steps: NewStep[] = [];
    const progressed: string[] = [];
    const unchanged: string[] = [];
    for (const [n, { index, command, runId }] of held.entries()) {
      const position = positions[n];
      if (position === undefined) throw new Error("journal positions came back short");
      const outcome = classifyStepReport(position, command);
      switch (outcome.kind) {
        case "mismatch":
          results[index] = { ok: false, error: new StepMismatchError(command.seq) };
          break;
        case "gap":
          results[index] = {
            ok: false,
            error: new InvalidArgumentError(
              `seq ${String(command.seq)} skips ahead: expected step ${String(outcome.expected)}`,
            ),
          };
          break;
        case "too_many_steps":
          results[index] = {
            ok: false,
            error: new InvalidArgumentError(
              `a run may record at most ${String(MAX_STEPS_PER_RUN)} steps`,
            ),
          };
          break;
        case "duplicate":
          unchanged.push(command.taskId);
          results[index] = { ok: true, value: { recorded: false } };
          break;
        case "record": {
          const llm = llms[index];
          steps.push({
            runId,
            seq: command.seq,
            name: command.name,
            output: command.output,
            durationMs: command.durationMs,
            ...(llm === undefined ? { kind: "run" } : { kind: "llm", llm }),
          });
          progressed.push(command.taskId);
          results[index] = { ok: true, value: { recorded: true } };
          break;
        }
      }
    }
    await insertSteps(tx, steps);
    await markRunsRunning(
      tx,
      steps.map((step) => step.runId),
    );
    await renewAfterReports(tx, progressed, unchanged, deps.leaseMs);
    return results;
  });

  // After the commit, and only for reports that recorded a step: a resent report or a
  // rolled-back batch counts nothing, so the totals match the steps table.
  for (const [index, outcome] of outcomes.entries()) {
    if (!outcome.ok && outcome.error instanceof LeaseLostError)
      deps.metrics.fencedCompletions.inc();
    if (!outcome.ok || !outcome.value.recorded) continue;
    const command = commands[index];
    const run = runs[index];
    const llm = llms[index];
    if (command !== undefined && run !== undefined) {
      deps.metrics.stepDuration.observe(
        { workflow: run.workflow, step: command.name },
        command.durationMs / 1000,
      );
      deps.tracer?.stepRecorded({
        ...run,
        seq: command.seq,
        name: command.name,
        durationMs: command.durationMs,
        ...(llm === undefined ? {} : { llm }),
      });
    }
    if (llm !== undefined) countLlmUsage(deps.metrics, llm);
  }
  return outcomes;
}

/** Records one finished step: a batch of one. */
export async function reportStep(
  deps: ReportStepDeps,
  command: ReportStepCommand,
): Promise<{ readonly recorded: boolean }> {
  const [outcome] = await reportSteps(deps, [command]);
  if (outcome === undefined) throw new Error("a batch of one returned no outcome");
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function countLlmUsage(metrics: EngineMetrics, llm: LlmRecord): void {
  metrics.llmTokens.inc({ model: llm.model, direction: "input" }, llm.inputTokens);
  metrics.llmTokens.inc({ model: llm.model, direction: "output" }, llm.outputTokens);
  if (llm.costUsd !== undefined) metrics.llmCostUsd.inc({ model: llm.model }, llm.costUsd);
}
