/** Bounds a step's maxAttempts: a step that needs more is better served by a longer cap. */
export const MAX_STEP_ATTEMPTS = 100;

export interface RetryPolicy {
  /** The ceiling of the first retry's delay. */
  readonly baseMs: number;
  /** No retry waits longer than this. */
  readonly capMs: number;
}

/**
 * Full jitter (PRD §5): a uniform draw from [0, min(cap, base × 2^(failures - 1))). Steps
 * that failed together, say during a provider outage, come back spread out instead of
 * returning at the same moment and failing again.
 */
export function retryDelayMs(
  failures: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  // 2^n is Infinity for large n; min() keeps the ceiling finite.
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (failures - 1));
  return Math.floor(random() * ceiling);
}

export interface StepFailureFacts {
  /** Consecutive failures of this step, including this one. */
  readonly failures: number;
  readonly retryable: boolean;
  readonly maxAttempts: number;
}

export type StepFailureDecision =
  | { readonly kind: "retry"; readonly delayMs: number }
  | { readonly kind: "fail"; readonly reason: "non_retryable" | "attempts_exhausted" };

/** What happens to a run after one of its steps failed. */
export function decideAfterStepFailure(
  facts: StepFailureFacts,
  policy: RetryPolicy,
  random: () => number = Math.random,
): StepFailureDecision {
  if (!facts.retryable) return { kind: "fail", reason: "non_retryable" };
  if (facts.failures >= facts.maxAttempts) return { kind: "fail", reason: "attempts_exhausted" };
  return { kind: "retry", delayMs: retryDelayMs(facts.failures, policy, random) };
}
