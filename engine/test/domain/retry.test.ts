import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decideAfterStepFailure,
  MAX_STEP_ATTEMPTS,
  retryDelayMs,
  type RetryPolicy,
} from "../../src/domain/retry.js";

const policy: RetryPolicy = { baseMs: 1000, capMs: 600_000 };
const draw = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });

describe("retryDelayMs", () => {
  it("draws from [0, min(cap, base × 2^(failures - 1))): full jitter", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000 }), draw, (failures, r) => {
        const delay = retryDelayMs(failures, policy, () => r);
        const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (failures - 1));
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThan(ceiling);
      }),
    );
  });

  it("doubles the ceiling per failure until the cap", () => {
    const highest = (failures: number) => retryDelayMs(failures, policy, () => 0.999_999_9);
    expect(highest(1)).toBe(999);
    expect(highest(2)).toBe(1999);
    expect(highest(10)).toBe(511_999);
    expect(highest(11)).toBe(599_999);
    expect(highest(500)).toBe(599_999);
  });

  it("spreads retries that failed at the same moment", () => {
    const delays = Array.from({ length: 200 }, () => retryDelayMs(8, policy));
    expect(new Set(delays).size).toBeGreaterThan(150);
  });
});

describe("decideAfterStepFailure", () => {
  it("retries a retryable failure while attempts remain", () => {
    expect(
      decideAfterStepFailure({ failures: 1, retryable: true, maxAttempts: 3 }, policy, () => 0.5),
    ).toEqual({ kind: "retry", delayMs: 500 });
    expect(
      decideAfterStepFailure({ failures: 2, retryable: true, maxAttempts: 3 }, policy, () => 0.5),
    ).toEqual({ kind: "retry", delayMs: 1000 });
  });

  it("fails the run once the failures reach maxAttempts", () => {
    expect(
      decideAfterStepFailure({ failures: 3, retryable: true, maxAttempts: 3 }, policy),
    ).toEqual({ kind: "fail", reason: "attempts_exhausted" });
  });

  it("fails the run at once on a non-retryable failure", () => {
    expect(
      decideAfterStepFailure({ failures: 1, retryable: false, maxAttempts: 10 }, policy),
    ).toEqual({ kind: "fail", reason: "non_retryable" });
  });

  it("never retries more often than maxAttempts allows, for any input", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: MAX_STEP_ATTEMPTS }),
        fc.boolean(),
        (failures, maxAttempts, retryable) => {
          const decision = decideAfterStepFailure({ failures, retryable, maxAttempts }, policy);
          expect(decision.kind === "retry").toBe(retryable && failures < maxAttempts);
        },
      ),
    );
  });
});
