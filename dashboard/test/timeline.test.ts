import { describe, expect, it } from "vitest";
import type { RunDetail } from "../src/lib/schema.js";
import { formatDuration, layoutTimeline } from "../src/lib/timeline.js";

const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

function run(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    run: {
      runId: "r",
      tenantId: "t",
      workflow: "w",
      status: "succeeded",
      createdAt: at(0),
      updatedAt: at(0),
    },
    input: {},
    steps: [],
    attempts: [],
    ...overrides,
  };
}

const step = (seq: number, start: number, end: number, kind = "run") => ({
  seq,
  name: `s${String(seq)}`,
  kind,
  output: null,
  attempts: 1,
  startedAt: at(start),
  finishedAt: at(end),
});

describe("the run timeline", () => {
  it("places each step by its time in the run, failed attempts before their step", () => {
    const { spanMs, bars } = layoutTimeline(
      run({
        steps: [step(0, 0, 1000), step(1, 3000, 4000, "llm")],
        attempts: [{ seq: 1, failure: 1, error: {}, startedAt: at(1000), finishedAt: at(2000) }],
      }),
      T0 + 99_999,
    );

    expect(spanMs).toBe(4000);
    expect(bars.map((b) => [b.key, b.kind, b.left, b.width])).toEqual([
      ["s-0", "run", 0, 25],
      ["a-1-1", "failed", 25, 25],
      ["s-1", "llm", 75, 25],
    ]);
    expect(bars[1]?.name).toBe("s1");
  });

  it("runs a live run's span to now, so a step in progress has room", () => {
    const { spanMs, bars } = layoutTimeline(
      run({ run: { ...run().run, status: "running" }, steps: [step(0, 0, 500)] }),
      T0 + 2000,
    );

    expect(spanMs).toBe(2000);
    expect(bars[0]?.width).toBe(25);
  });

  it("draws instant steps as a mark, and a replay's copied steps from its start", () => {
    const { bars } = layoutTimeline(
      run({ steps: [step(0, -60_000, -59_000), step(1, 1000, 1000), step(2, 0, 100_000)] }),
      T0,
    );

    expect(bars[0]).toMatchObject({ startMs: 0, endMs: 0, left: 0 });
    expect(bars[1]?.width).toBeGreaterThan(0);
    for (const bar of bars) expect(bar.left + bar.width).toBeLessThanOrEqual(100);
  });

  it("spans a sleep to the next step and an event wait back to the previous one", () => {
    const { bars } = layoutTimeline(
      run({
        steps: [
          step(0, 0, 100),
          step(1, 100, 100, "sleep"),
          step(2, 5000, 5100),
          step(3, 9000, 9000, "wait_event"),
        ],
      }),
      T0,
    );

    expect(bars.map((b) => [b.kind, b.startMs, b.endMs])).toEqual([
      ["run", 0, 100],
      ["sleep", 100, 5000],
      ["run", 5000, 5100],
      ["wait_event", 5100, 9000],
    ]);
  });

  it.each([
    [850, "850 ms"],
    [3200, "3.2 s"],
    [250_000, "4 min 10 s"],
    [7_500_000, "2 h 5 min"],
  ])("formats %i ms as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});
