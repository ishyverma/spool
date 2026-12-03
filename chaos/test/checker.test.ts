import { describe, expect, it } from "vitest";
import {
  checkRuns,
  type CheckInput,
  type RunRecord,
  type StepRecord,
} from "../src/scenarios/checker.js";
import { expectedRun } from "../src/scenarios/ledgered.js";

/** A correct run of `steps` steps with input n, as the database and ledger would show it. */
function correctRun(id: string, n: number, steps: number, sleepMs?: number) {
  const input = { n, steps, ...(sleepMs === undefined ? {} : { sleepMs }) };
  const expected = expectedRun(input);
  const run: RunRecord = { id, status: "succeeded", input, output: expected.output };
  const journal: StepRecord[] = expected.steps.map((s) => ({
    runId: id,
    seq: s.seq,
    name: s.name,
    output: s.output,
  }));
  const effects = expected.steps.flatMap((s) =>
    s.effect === undefined ? [] : [[`${id}:${String(s.seq)}`, s.effect] as const],
  );
  return { run, journal, effects };
}

function world(...runs: ReturnType<typeof correctRun>[]): CheckInput {
  return {
    runs: runs.map((r) => r.run),
    steps: runs.flatMap((r) => r.journal),
    effects: new Map(runs.flatMap((r) => r.effects)),
  };
}

describe("checkRuns", () => {
  it("passes correct runs", () => {
    const report = checkRuns(world(correctRun("a", 0, 3), correctRun("b", 10, 1)));

    expect(report).toEqual({ runs: 2, effects: 4, violations: [] });
  });

  it("passes a run that slept between its steps, whose effects sit at the steps' positions", () => {
    const run = correctRun("a", 0, 3, 50);

    expect(run.journal.map((s) => s.name)).toEqual([
      "step-0",
      "(sleep)",
      "step-1",
      "(sleep)",
      "step-2",
    ]);
    expect(checkRuns(world(run))).toEqual({ runs: 1, effects: 3, violations: [] });
  });

  it("reports a sleeping run whose sleep is missing from the journal", () => {
    const run = correctRun("a", 0, 2, 50);

    const report = checkRuns({ ...world(run), steps: run.journal.filter((s) => s.seq !== 1) });

    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatch(/^run a: journal/);
  });

  it("reports a run that did not succeed", () => {
    const run = correctRun("a", 0, 2);
    const input = world(run);

    const report = checkRuns({ ...input, runs: [{ ...run.run, status: "running", output: null }] });

    expect(report.violations).toEqual(["run a: running, not succeeded"]);
  });

  it("reports a wrong output", () => {
    const run = correctRun("a", 0, 2);

    const report = checkRuns({ ...world(run), runs: [{ ...run.run, output: { total: 3 } }] });

    expect(report.violations).toEqual(['run a: output {"total":3}, expected {"total":2}']);
  });

  it("reports a lost step in the journal", () => {
    const run = correctRun("a", 0, 3);

    const report = checkRuns({ ...world(run), steps: run.journal.slice(0, 2) });

    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]).toMatch(/^run a: journal/);
  });

  it("reports a missing effect", () => {
    const run = correctRun("a", 0, 3);
    const effects = new Map(run.effects);
    effects.delete("a:1");

    const report = checkRuns({ ...world(run), effects });

    expect(report.violations).toEqual(["run a: effect of step-1 is missing"]);
  });

  it("reports an effect recorded twice under another key", () => {
    const run = correctRun("a", 0, 2);
    const effects = new Map([...run.effects, ["a:1:retry", { step: 1, value: 2 }] as const]);

    const report = checkRuns({ ...world(run), effects });

    expect(report.violations).toEqual(["ledger: effect a:1:retry belongs to no step of any run"]);
  });

  it("reports an effect with the wrong value", () => {
    const run = correctRun("a", 5, 1);
    const effects = new Map([["a:0", { step: 0, value: 99 }]]);

    const report = checkRuns({ ...world(run), effects });

    expect(report.violations).toEqual([
      'run a: effect of step-0 is {"step":0,"value":99}, expected {"step":0,"value":6}',
    ]);
  });

  it("reports an effect of a run that does not exist", () => {
    const report = checkRuns({ runs: [], steps: [], effects: new Map([["ghost:0", 1]]) });

    expect(report.violations).toEqual(["ledger: effect ghost:0 belongs to no step of any run"]);
  });
});
