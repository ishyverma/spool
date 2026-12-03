import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseProcStat } from "../src/cpu.js";
import { csvLine, medianBy, parseCpuTime, percentiles } from "../src/stats.js";

describe("percentiles", () => {
  it("uses nearest rank, so every percentile is an observed sample", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentiles(samples)).toEqual({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(percentiles([7])).toEqual({ count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
  });

  it("reports missing values, not zero, for no samples", () => {
    expect(percentiles([]).p99).toBeNaN();
  });

  it("is ordered, drawn from the samples, and ignores input order", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 10_000 }), { minLength: 1 }), (samples) => {
        const result = percentiles(samples);
        expect(result.p50).toBeLessThanOrEqual(result.p95);
        expect(result.p95).toBeLessThanOrEqual(result.p99);
        expect(result.p99).toBeLessThanOrEqual(result.max);
        expect(samples).toContain(result.p99);
        expect(percentiles(samples.toReversed())).toEqual(result);
      }),
    );
  });
});

describe("medianBy", () => {
  it("picks the middle run, the lower one of an even count", () => {
    expect(medianBy([{ v: 3 }, { v: 1 }, { v: 2 }], (x) => x.v)).toEqual({ v: 2 });
    expect(medianBy([{ v: 4 }, { v: 1 }], (x) => x.v)).toEqual({ v: 1 });
    expect(() => medianBy([], () => 0)).toThrow(RangeError);
  });
});

describe("parseCpuTime", () => {
  it.each([
    ["0:01.50", 1.5],
    ["12:03.25", 723.25],
    ["01:02:03", 3723],
    ["2-00:00:10", 172_810],
    ["  0:00.00\n", 0],
  ])("reads %j as %d s", (text, seconds) => {
    expect(parseCpuTime(text)).toBeCloseTo(seconds, 6);
  });

  it("refuses anything else", () => {
    expect(() => parseCpuTime("n/a")).toThrow(/not a ps CPU time/);
  });
});

describe("csvLine", () => {
  it("quotes text that needs it and leaves missing numbers empty", () => {
    expect(csvLine(["a", 1.5, null, Number.NaN, 'say "hi", ok'])).toBe('a,1.5,,,"say ""hi"", ok"');
  });
});

describe("parseProcStat", () => {
  it("adds user and system ticks, even when the command name has spaces and parentheses", () => {
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime …
    const line = "4242 (node (worker) x) S 1 4242 4242 0 -1 4194560 900 0 0 0 250 75 0 0 20 0 11 0";
    expect(parseProcStat(line, 100)).toBeCloseTo(3.25, 6);
  });

  it("refuses a line it cannot read", () => {
    expect(() => parseProcStat("garbage", 100)).toThrow(/not a \/proc/);
  });
});
