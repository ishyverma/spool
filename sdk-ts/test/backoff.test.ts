import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { abortable, backoffDelay, sleep } from "../src/backoff.js";

const policy = { baseMs: 100, capMs: 5000 };

describe("backoffDelay", () => {
  it("draws from [0, min(cap, base × 2^attempt)) with full jitter", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (attempt, draw) => {
          const delay = backoffDelay(attempt, policy, () => draw);
          const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** attempt);
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThan(ceiling);
          expect(Number.isFinite(delay)).toBe(true);
        },
      ),
    );
  });

  it("grows with the attempt until the cap", () => {
    const highest = (attempt: number) => backoffDelay(attempt, policy, () => 0.999_999);
    expect(highest(0)).toBe(99);
    expect(highest(3)).toBe(799);
    expect(highest(6)).toBe(4999);
    expect(highest(50)).toBe(4999);
  });

  it("can draw zero, so retries are spread from the start", () => {
    expect(backoffDelay(5, policy, () => 0)).toBe(0);
  });
});

describe("sleep and abortable", () => {
  it("sleep rejects with the abort reason as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const pending = sleep(60_000, controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("abortable rejects with the reason while the promise is still pending", async () => {
    const controller = new AbortController();
    const reason = new Error("lease lost");
    const pending = abortable(new Promise<never>(() => undefined), controller.signal);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("abortable passes the promise's value through when it settles first", async () => {
    await expect(abortable(Promise.resolve(7), new AbortController().signal)).resolves.toBe(7);
  });
});
