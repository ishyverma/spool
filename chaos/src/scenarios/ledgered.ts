/**
 * The chaos workload: a run of `steps` steps; step i adds one to its input and records
 * that as its effect in the ledger, under the step's idempotency key. Everything a correct
 * run must produce follows from its input, so the checker can verify it independently.
 */
export const LEDGERED_WORKFLOW = "ledgered";

export interface LedgeredInput {
  readonly n: number;
  readonly steps: number;
}

export interface ExpectedStep {
  readonly name: string;
  readonly output: number;
  /** What the step records in the ledger. */
  readonly effect: { readonly step: number; readonly value: number };
}

export interface Expected {
  readonly steps: readonly ExpectedStep[];
  readonly output: { readonly total: number };
}

export function stepName(index: number): string {
  return `step-${String(index)}`;
}

export function expectedRun(input: LedgeredInput): Expected {
  const steps = Array.from({ length: input.steps }, (_, i) => ({
    name: stepName(i),
    output: input.n + i + 1,
    effect: { step: i, value: input.n + i + 1 },
  }));
  return { steps, output: { total: input.n + input.steps } };
}

export function isLedgeredInput(value: unknown): value is LedgeredInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "n" in value &&
    typeof value.n === "number" &&
    "steps" in value &&
    typeof value.steps === "number"
  );
}
