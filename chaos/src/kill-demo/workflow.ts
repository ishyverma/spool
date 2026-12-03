import { workflow, type WorkflowContext } from "@spool/sdk";
import type { WorkerEvent } from "../harness/events.js";
import { recordEffect } from "../harness/ledger.js";
import { WORKFLOW, type StepName } from "./steps.js";

export interface ReportInput {
  readonly topic: string;
}

export interface WorkflowSettings {
  readonly worker: string;
  readonly stepMs: number;
  /** The paid summarization API "summarize" calls, with the step's idempotency key. */
  readonly apiUrl: string;
  readonly emit: (event: WorkerEvent) => void;
}

/**
 * A three-step "research" workflow whose steps take a while, so a worker can be killed in
 * the middle of one. It reports every step it executes, and every step it got back from the
 * journal without executing, so the driver can show what replay did. Its second step has a
 * side effect: a call to a paid API, deduplicated by ctx.idempotencyKey.
 */
export function reportWorkflow({ worker, stepMs, apiUrl, emit }: WorkflowSettings) {
  return workflow(WORKFLOW, async (ctx, input: ReportInput) => {
    const { runId, attempt } = ctx;
    emit({ event: "attempt", worker, runId, attempt });

    async function step<T>(name: StepName, work: () => T | Promise<T>): Promise<T> {
      // An object, so the check below reads what the step function set.
      const ran = { executed: false };
      const output = await ctx.step(name, async () => {
        ran.executed = true;
        emit({ event: "executing", worker, runId, attempt, step: name });
        const output = await work();
        await pause(stepMs, ctx);
        return output;
      });
      if (!ran.executed) emit({ event: "replayed", worker, runId, attempt, step: name });
      return output;
    }

    const sources = await step("fetch-sources", () => [
      `${input.topic}: paper`,
      `${input.topic}: blog post`,
    ]);
    const summary = await step("summarize", async () => {
      // The effect happens at the start of the step, so a worker killed mid-step has
      // already paid for it: the case idempotency keys exist for.
      await recordEffect(apiUrl, ctx.idempotencyKey, { summarize: input.topic });
      return `${String(sources.length)} sources on ${input.topic}`;
    });
    return step("write-report", () => ({ topic: input.topic, summary }));
  });
}

/** Waits like a slow API call would, and stops early if the run must stop on this worker. */
function pause(ms: number, ctx: WorkflowContext): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    ctx.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
