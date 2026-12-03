import { NonRetryableError } from "@spool/sdk";

/** The node name that ends a graph run. */
export const END = "__end__";

export interface NodeResult<S> {
  readonly state: S;
  /** The node to run next, or END. */
  readonly next: string;
}

/**
 * One node of a graph: reads the state, does its work through the context (ctx.step,
 * ctx.llm, ctx.waitForEvent), and returns the new state and the next node. `visit` counts
 * this node's runs in the current graph run, from 1, so a node that runs in a loop can
 * give each of its steps a stable, distinct name.
 */
export type GraphNode<S, C> = (ctx: C, state: S, visit: number) => Promise<NodeResult<S>>;

export interface Graph<S, C> {
  readonly start: string;
  readonly nodes: Readonly<Record<string, GraphNode<S, C>>>;
  /** Node runs before the graph is stopped as runaway: a model that never says it is done. */
  readonly maxSteps: number;
}

/**
 * Runs a LangGraph-style state graph on a Spool run. The runner keeps nothing durable of
 * its own: every effect and every non-deterministic choice happens in a node's steps,
 * which Spool records. So when a run resumes on another worker, the graph runs again from
 * the start, each recorded step returns its stored result, the same edges are taken, and
 * execution reaches the first unrecorded step with the same state as before the crash.
 *
 * The rule for nodes follows: decide the next node only from the state and from step
 * results, never from the clock, randomness or anything read outside a step.
 */
export async function runGraph<S, C>(ctx: C, graph: Graph<S, C>, initial: S): Promise<S> {
  let state = initial;
  let current = graph.start;
  const visits = new Map<string, number>();
  for (let ran = 0; ran < graph.maxSteps; ran++) {
    if (current === END) return state;
    const node = graph.nodes[current];
    if (node === undefined) throw new NonRetryableError(`the graph has no node "${current}"`);
    const visit = (visits.get(current) ?? 0) + 1;
    visits.set(current, visit);
    const result = await node(ctx, state, visit);
    state = result.state;
    current = result.next;
  }
  if (current === END) return state;
  // A loop that never ends would run again on every retry; failing it for good is the fix.
  throw new NonRetryableError(
    `the graph did not finish within ${String(graph.maxSteps)} node runs`,
  );
}
