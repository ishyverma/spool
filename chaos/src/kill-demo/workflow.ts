import { workflow, type WorkflowContext } from "@spool/sdk";
import { WORKFLOW, type StepName, type WorkerEvent } from "./events.js";

export interface ReportInput {
  readonly topic: string;
}

/**
 * A three-step "research" workflow whose steps take a while, so a worker can be killed in
 * the middle of one. It reports every step it executes, and every step it got back from the
 * journal without executing, so the driver can show what replay did.
 */
export function reportWorkflow(worker: string, stepMs: number, emit: (event: WorkerEvent) => void) {
  return workflow(WORKFLOW, async (ctx, input: ReportInput) => {
    const { runId, attempt } = ctx;
    emit({ event: "attempt", worker, runId, attempt });

    async function step<T>(name: StepName, work: () => T): Promise<T> {
      // An object, so the check below reads what the step function set.
      const ran = { executed: false };
      const output = await ctx.step(name, async () => {
        ran.executed = true;
        emit({ event: "executing", worker, runId, attempt, step: name });
        await pause(stepMs, ctx);
        return work();
      });
      if (!ran.executed) emit({ event: "replayed", worker, runId, attempt, step: name });
      return output;
    }

    const sources = await step("fetch-sources", () => [
      `${input.topic}: paper`,
      `${input.topic}: blog post`,
    ]);
    const summary = await step(
      "summarize",
      () => `${String(sources.length)} sources on ${input.topic}`,
    );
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
