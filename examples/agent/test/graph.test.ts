import { NonRetryableError } from "@spool/sdk";
import { describe, expect, it } from "vitest";
import { END, runGraph, type Graph } from "../src/graph.js";

/** Counts up through a loop node until a limit, then ends: the shape of a tool loop. */
function counter(limit: number, maxSteps = 10): Graph<{ n: number; trail: string[] }, null> {
  return {
    start: "inc",
    maxSteps,
    nodes: {
      inc: (_ctx, state, visit) =>
        Promise.resolve({
          state: { n: state.n + 1, trail: [...state.trail, `inc#${String(visit)}`] },
          next: state.n + 1 >= limit ? "done" : "inc",
        }),
      done: (_ctx, state) =>
        Promise.resolve({ state: { ...state, trail: [...state.trail, "done"] }, next: END }),
    },
  };
}

describe("runGraph", () => {
  it("follows the edges until END, numbering each node's visits", async () => {
    const final = await runGraph(null, counter(3), { n: 0, trail: [] });
    expect(final).toEqual({ n: 3, trail: ["inc#1", "inc#2", "inc#3", "done"] });
  });

  it("fails for good when the graph does not finish within maxSteps", async () => {
    await expect(runGraph(null, counter(100, 5), { n: 0, trail: [] })).rejects.toBeInstanceOf(
      NonRetryableError,
    );
  });

  it("fails for good on an edge to a node that does not exist", async () => {
    const graph: Graph<null, null> = {
      start: "a",
      maxSteps: 5,
      nodes: { a: () => Promise.resolve({ state: null, next: "missing" }) },
    };
    await expect(runGraph(null, graph, null)).rejects.toThrow(/no node "missing"/);
  });
});
