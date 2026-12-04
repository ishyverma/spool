import { describe, expect, it } from "vitest";
import { groupOf, summarize, timeAgo } from "../src/lib/overview.js";
import type { RunStatus, RunSummary } from "../src/lib/schema.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");

function run(status: RunStatus, minutesAgo: number, workflow = "w", tenantId = "t"): RunSummary {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    runId: `${status}-${String(minutesAgo)}`,
    tenantId,
    workflow,
    status,
    createdAt: at,
    updatedAt: at,
  };
}

describe("the overview", () => {
  it("counts runs by status group and by status, most first", () => {
    const overview = summarize(
      [
        run("succeeded", 1),
        run("succeeded", 2),
        run("failed", 3),
        run("running", 4),
        run("sleeping", 5),
        run("cancelled", 6),
      ],
      NOW,
    );

    expect(overview.total).toBe(6);
    expect(overview.byGroup).toEqual({ succeeded: 2, failed: 1, cancelled: 1, active: 2 });
    expect(overview.byStatus[0]).toEqual({ status: "succeeded", count: 2 });
    expect(groupOf("waiting")).toBe("active");
  });

  it("spreads creations over equal buckets from the oldest run to now", () => {
    const overview = summarize(
      [run("succeeded", 0), run("failed", 59), run("queued", 30, "x", "u")],
      NOW,
      4,
    );

    expect(overview.spanMs).toBe(59 * 60_000);
    expect(overview.buckets.map((b) => [b.succeeded, b.failed, b.other])).toEqual([
      [0, 1, 0],
      [0, 0, 1],
      [0, 0, 0],
      [1, 0, 0],
    ]);
    expect([overview.workflows, overview.tenants]).toEqual([2, 2]);
  });

  it("charts only the last day, so one old run cannot flatten the chart", () => {
    const overview = summarize([run("succeeded", 10), run("queued", 66 * 60)], NOW, 2);

    expect(overview.total).toBe(2);
    expect(overview.spanMs).toBe(10 * 60_000);
    expect(overview.buckets.reduce((n, b) => n + b.succeeded + b.other, 0)).toBe(1);
  });

  it("covers at least a minute, and nothing at all", () => {
    expect(summarize([], NOW).spanMs).toBe(60_000);
    expect(summarize([], NOW).total).toBe(0);
  });

  it.each([
    [10, "just now"],
    [600, "10 min ago"],
    [7200, "2 h ago"],
    [3 * 86_400, "3 d ago"],
  ])("says %i seconds ago as %s", (seconds, text) => {
    expect(timeAgo(new Date(NOW - seconds * 1000).toISOString(), NOW)).toBe(text);
  });
});
