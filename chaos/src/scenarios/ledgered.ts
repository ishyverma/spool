/**
 * The chaos workload: a run of `steps` steps; step i adds one to its input and records
 * that as its effect in the ledger, under the step's idempotency key. With `sleepMs`, the
 * run also sleeps that long between steps, so kills land on sleeping and woken runs too.
 * Everything a correct run must produce follows from its input, so the checker can verify
 * it independently.
 */
export const LEDGERED_WORKFLOW = "ledgered";

/** What the SDK records a sleep as. */
export const SLEEP_STEP_NAME = "(sleep)";

export interface LedgeredInput {
  readonly n: number;
  readonly steps: number;
  readonly sleepMs?: number;
}

export interface ExpectedStep {
  /** Position in the journal: sleeps take positions too. */
  readonly seq: number;
  readonly name: string;
  readonly output: number | null;
  /** What the step records in the ledger; a sleep records nothing. */
  readonly effect?: { readonly step: number; readonly value: number };
}

export interface Expected {
  readonly steps: readonly ExpectedStep[];
  readonly output: { readonly total: number };
}

export function stepName(index: number): string {
  return `step-${String(index)}`;
}

/** Whether the run sleeps after step `index`: between steps, never after the last. */
export function sleepsAfter(input: LedgeredInput, index: number): boolean {
  return input.sleepMs !== undefined && index < input.steps - 1;
}

export function expectedRun(input: LedgeredInput): Expected {
  const steps: ExpectedStep[] = [];
  for (let i = 0; i < input.steps; i++) {
    const value = input.n + i + 1;
    steps.push({ seq: steps.length, name: stepName(i), output: value, effect: { step: i, value } });
    if (sleepsAfter(input, i))
      steps.push({ seq: steps.length, name: SLEEP_STEP_NAME, output: null });
  }
  return { steps, output: { total: input.n + input.steps } };
}

export function isLedgeredInput(value: unknown): value is LedgeredInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "n" in value &&
    typeof value.n === "number" &&
    "steps" in value &&
    typeof value.steps === "number" &&
    (!("sleepMs" in value) || typeof value.sleepMs === "number")
  );
}
