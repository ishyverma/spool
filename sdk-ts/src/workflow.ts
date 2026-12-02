import type { WorkflowContext } from "./context.js";

/** A named workflow function, registered with a Worker. */
export interface Workflow<Input = unknown, Output = unknown> {
  readonly name: string;
  readonly run: (ctx: WorkflowContext, input: Input) => Promise<Output>;
}

/**
 * Defines a workflow. `name` is what runs are triggered with; it must not change while runs
 * of it are in flight. The function runs from the top on every attempt, so everything with
 * an effect or a cost belongs inside `ctx.step`. `Input` is not checked at runtime: it is
 * whatever JSON the run was triggered with.
 */
export function workflow<Input = unknown, Output = unknown>(
  name: string,
  run: (ctx: WorkflowContext, input: Input) => Promise<Output>,
): Workflow<Input, Output> {
  return { name, run };
}
