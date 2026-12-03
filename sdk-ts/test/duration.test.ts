import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_DURATION_MS, parseDuration, toMilliseconds, type Duration } from "../src/duration.js";

describe("toMilliseconds", () => {
  it.each<[Duration, number]>([
    [0, 0],
    [1500, 1500],
    ["250ms", 250],
    ["30s", 30_000],
    ["5m", 300_000],
    ["1.5h", 5_400_000],
    ["24h", 86_400_000],
    ["7d", 604_800_000],
    ["365d", MAX_DURATION_MS],
  ])("reads %s as %d ms", (duration, ms) => {
    expect(toMilliseconds(duration)).toBe(ms);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_DURATION_MS + 1])(
    "refuses the number %d",
    (duration) => {
      expect(() => toMilliseconds(duration)).toThrow(RangeError);
    },
  );

  it.each(["", "10", "10 s", "-5s", "5w", "1e3ms", "s", "366d", ".5s"])(
    'refuses "%s"',
    (duration) => {
      // Strings outside the type are what untyped callers (JavaScript, JSON config) can send.
      expect(() => toMilliseconds(duration as Duration)).toThrow(RangeError);
    },
  );

  it("agrees between a number and the same length in ms", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_DURATION_MS }), (ms) => {
        // `${number}ms` exactly; String() only satisfies the lint rule on template numbers.
        const text = `${String(ms)}ms` as `${number}ms`;
        expect(toMilliseconds(text)).toBe(toMilliseconds(ms));
      }),
    );
  });
});

describe("parseDuration", () => {
  it.each([
    ["1500", 1500],
    ["30s", 30_000],
    ["24h", 86_400_000],
  ])("reads %s as %d ms", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(["", "1.5", "soon", "-3s", "366d"])('refuses "%s"', (text) => {
    expect(() => parseDuration(text)).toThrow(RangeError);
  });
});
