import { describe, expect, it, vi } from "vitest";
import { RunContext, type RecordedStep, type StepResult } from "../src/context.js";
import { LeaseLostError, StepMismatchError } from "../src/errors.js";

function context(journal: RecordedStep[], signal = new AbortController().signal) {
  const recorded: StepResult[] = [];
  const ctx = new RunContext("run-1", "w", 1, signal, journal, (step) => {
    recorded.push(step);
    return Promise.resolve();
  });
  return { ctx, recorded };
}

describe("ctx.step", () => {
  it("runs a new step, records it at the next position and returns its output", async () => {
    const { ctx, recorded } = context([]);

    const first = await ctx.step("plan", () => ({ queries: ["a"] }));
    const second = await ctx.step("search", () => Promise.resolve("notes"));

    expect([first, second]).toEqual([{ queries: ["a"] }, "notes"]);
    expect(recorded.map(({ seq, name, output }) => ({ seq, name, output }))).toEqual([
      { seq: 0, name: "plan", output: { queries: ["a"] } },
      { seq: 1, name: "search", output: "notes" },
    ]);
  });

  it("replays recorded steps from the journal without calling them, then runs the rest", async () => {
    const { ctx, recorded } = context([
      { seq: 0, name: "plan", output: { queries: ["stored"] } },
      { seq: 1, name: "search", output: "stored notes" },
    ]);
    const plan = vi.fn(() => ({ queries: ["fresh"] }));
    const search = vi.fn(() => "fresh notes");

    const outputs = [
      await ctx.step("plan", plan),
      await ctx.step("search", search),
      await ctx.step("write", () => "report"),
    ];

    expect(outputs).toEqual([{ queries: ["stored"] }, "stored notes", "report"]);
    expect(plan).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(recorded.map((step) => [step.seq, step.name])).toEqual([[2, "write"]]);
  });

  it("fails loudly when a recorded step has a different name, without running anything", async () => {
    const { ctx, recorded } = context([{ seq: 0, name: "plan", output: 1 }]);
    const renamed = vi.fn(() => 2);

    await expect(ctx.step("make-plan", renamed)).rejects.toThrow(StepMismatchError);
    await expect(ctx.step("make-plan", renamed)).rejects.toThrow(
      'step 0 is "make-plan" in this code but was recorded as "plan"',
    );
    expect(renamed).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("stops before the next step once the lease is lost, even a recorded one", async () => {
    const controller = new AbortController();
    const { ctx, recorded } = context([{ seq: 0, name: "a", output: 1 }], controller.signal);
    controller.abort(new LeaseLostError());
    const step = vi.fn(() => 1);

    await expect(ctx.step("a", step)).rejects.toThrow(LeaseLostError);
    await expect(ctx.step("b", step)).rejects.toThrow(LeaseLostError);
    expect(step).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("does not report a step whose lease was lost while it ran", async () => {
    const controller = new AbortController();
    const { ctx, recorded } = context([], controller.signal);

    const running = ctx.step("slow", () => {
      controller.abort(new LeaseLostError());
      return "done";
    });

    await expect(running).rejects.toThrow(LeaseLostError);
    expect(recorded).toEqual([]);
  });

  it("does not record a step whose function threw, and the next call retries the position", async () => {
    const { ctx, recorded } = context([]);

    await expect(
      ctx.step("flaky", () => {
        throw new Error("provider down");
      }),
    ).rejects.toThrow("provider down");
    await ctx.step("flaky", () => "ok");

    expect(recorded.map((step) => [step.seq, step.name])).toEqual([[0, "flaky"]]);
  });

  it("rejects a step started while another is running, because positions would race", async () => {
    const { ctx } = context([]);
    const gate = Promise.withResolvers<string>();
    const first = ctx.step("a", () => gate.promise);

    await expect(ctx.step("b", () => "b")).rejects.toThrow(
      'ctx.step("b") was called while another step was running',
    );
    gate.resolve("a");
    await expect(first).resolves.toBe("a");
    await expect(ctx.step("b", () => "b")).resolves.toBe("b");
  });

  it("returns the stored JSON form on the first run, the same as a replay would", async () => {
    const { ctx, recorded } = context([]);
    const at = new Date("2026-12-02T00:00:00.000Z");

    const output = await ctx.step("when", () => ({ at, missing: undefined }));

    expect(output).toEqual({ at: "2026-12-02T00:00:00.000Z" });
    expect(recorded[0]?.output).toEqual(output);
  });

  it("does not advance when recording fails, so nothing is skipped", async () => {
    let fail = true;
    const recorded: number[] = [];
    const ctx = new RunContext("r", "w", 1, new AbortController().signal, [], (step) => {
      if (fail) return Promise.reject(new LeaseLostError());
      recorded.push(step.seq);
      return Promise.resolve();
    });

    await expect(ctx.step("a", () => 1)).rejects.toThrow(LeaseLostError);
    fail = false;
    await ctx.step("a", () => 1);

    expect(recorded).toEqual([0]);
  });
});
