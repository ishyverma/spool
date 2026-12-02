import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../../src/domain/journal.js";

const name = fc.string({ minLength: 1, maxLength: 8 });

describe("classifyStepReport", () => {
  it("records the next step", () => {
    expect(classifyStepReport({ next: 0, nameAtSeq: undefined }, { seq: 0, name: "plan" })).toEqual(
      { kind: "record" },
    );
    expect(classifyStepReport({ next: 3, nameAtSeq: undefined }, { seq: 3, name: "plan" })).toEqual(
      { kind: "record" },
    );
  });

  it("acknowledges a repeat of a recorded step without recording it again", () => {
    expect(
      classifyStepReport({ next: 3, nameAtSeq: "search" }, { seq: 1, name: "search" }),
    ).toEqual({ kind: "duplicate" });
  });

  it("rejects a different step at a recorded position: the workflow code changed", () => {
    expect(classifyStepReport({ next: 3, nameAtSeq: "search" }, { seq: 1, name: "email" })).toEqual(
      { kind: "mismatch" },
    );
  });

  it("rejects a step that skips ahead, naming the expected position", () => {
    expect(classifyStepReport({ next: 2, nameAtSeq: undefined }, { seq: 5, name: "x" })).toEqual({
      kind: "gap",
      expected: 2,
    });
  });

  it("rejects a step past the per-run cap", () => {
    expect(
      classifyStepReport(
        { next: MAX_STEPS_PER_RUN, nameAtSeq: undefined },
        { seq: MAX_STEPS_PER_RUN, name: "x" },
      ),
    ).toEqual({ kind: "too_many_steps" });
  });

  it("records only at the next position and never overwrites a recorded step", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX_STEPS_PER_RUN }),
        fc.integer({ min: 0, max: MAX_STEPS_PER_RUN + 5 }),
        name,
        name,
        (next, seq, recorded, reported) => {
          const position = { next, nameAtSeq: seq < next ? recorded : undefined };
          const outcome = classifyStepReport(position, { seq, name: reported });
          if (outcome.kind === "record") {
            expect(seq).toBe(next);
            expect(seq).toBeLessThan(MAX_STEPS_PER_RUN);
          }
          if (seq < next) {
            expect(outcome.kind).toBe(reported === recorded ? "duplicate" : "mismatch");
          }
        },
      ),
      { numRuns: 1000 },
    );
  });
});
