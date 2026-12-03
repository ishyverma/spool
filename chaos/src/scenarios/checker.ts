import { isDeepStrictEqual } from "node:util";
import { expectedRun, isLedgeredInput } from "./ledgered.js";

export interface RunRecord {
  readonly id: string;
  readonly status: string;
  readonly input: unknown;
  readonly output: unknown;
}

export interface StepRecord {
  readonly runId: string;
  readonly seq: number;
  readonly name: string;
  readonly output: unknown;
}

export interface CheckInput {
  readonly runs: readonly RunRecord[];
  /** Spool's journal, from its database. */
  readonly steps: readonly StepRecord[];
  /** The ledger's effects by idempotency key: what really happened outside Spool. */
  readonly effects: ReadonlyMap<string, unknown>;
}

export interface CheckReport {
  readonly runs: number;
  readonly effects: number;
  /** Empty when every run is correct. */
  readonly violations: readonly string[];
}

/**
 * The correctness checker (PRD "Chaos and correctness suite"). For every run: it reached a
 * terminal state and succeeded, its output and journal are what its input implies (no lost
 * or extra steps), and each step's effect appears in the ledger exactly once with the right
 * value. Effects the ledger holds for no step of any run are violations too: they would be
 * duplicates recorded under another key, or effects of lost runs.
 */
export function checkRuns(input: CheckInput): CheckReport {
  const violations: string[] = [];
  const journals = new Map<string, StepRecord[]>();
  for (const step of input.steps) {
    const journal = journals.get(step.runId) ?? [];
    journal.push(step);
    journals.set(step.runId, journal);
  }
  const expectedKeys = new Set<string>();

  for (const run of input.runs) {
    if (!isLedgeredInput(run.input)) {
      violations.push(
        `run ${run.id}: input ${JSON.stringify(run.input)} is not a chaos workload input`,
      );
      continue;
    }
    const expected = expectedRun(run.input);
    if (run.status !== "succeeded") {
      violations.push(`run ${run.id}: ${run.status}, not succeeded`);
    } else if (!isDeepStrictEqual(run.output, expected.output)) {
      violations.push(
        `run ${run.id}: output ${JSON.stringify(run.output)}, expected ${JSON.stringify(expected.output)}`,
      );
    }

    const journal = (journals.get(run.id) ?? []).toSorted((a, b) => a.seq - b.seq);
    const recorded = journal.map((s) => ({ seq: s.seq, name: s.name, output: s.output }));
    const wanted = expected.steps.map((s) => ({ seq: s.seq, name: s.name, output: s.output }));
    if (run.status === "succeeded" && !isDeepStrictEqual(recorded, wanted)) {
      violations.push(
        `run ${run.id}: journal ${JSON.stringify(recorded)}, expected ${JSON.stringify(wanted)}`,
      );
    }

    for (const step of expected.steps) {
      if (step.effect === undefined) continue;
      const key = `${run.id}:${String(step.seq)}`;
      expectedKeys.add(key);
      if (!input.effects.has(key)) {
        if (run.status === "succeeded")
          violations.push(`run ${run.id}: effect of ${step.name} is missing`);
      } else if (!isDeepStrictEqual(input.effects.get(key), step.effect)) {
        violations.push(
          `run ${run.id}: effect of ${step.name} is ${JSON.stringify(input.effects.get(key))}, expected ${JSON.stringify(step.effect)}`,
        );
      }
    }
  }

  for (const key of input.effects.keys()) {
    if (!expectedKeys.has(key))
      violations.push(`ledger: effect ${key} belongs to no step of any run`);
  }
  return { runs: input.runs.length, effects: input.effects.size, violations };
}
