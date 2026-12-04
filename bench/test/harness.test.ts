import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, inject, it } from "vitest";
import { agentHeadline, agentLimits, MAX_SLOTS_PER_WORKER, sizeAgentLoad } from "../src/agent.js";
import { eventsHeadline, runEvents, type EventsResult } from "../src/events.js";
import { fairnessHeadline, runFairness } from "../src/fairness.js";
import { runPoint, type PointConfig, type PointResult } from "../src/point.js";
import {
  hasUncommittedChanges,
  limitingFactor,
  niceScale,
  renderChart,
  toCsv,
  writeResults,
  writeSamples,
  type RunMeta,
} from "../src/report.js";
import { overloadReason, throughput, withinLatency, type PointSettings } from "../src/scenarios.js";
import { throughputDrift, type Sample } from "../src/sampler.js";
import { percentiles } from "../src/stats.js";

/** A synthetic point for the pure parts: the report, the chart and the capacity rule. */
function point(overrides: Partial<PointResult> = {}): PointResult {
  return {
    runs: 100,
    succeeded: 100,
    dispatchLagMs: percentiles([2, 3, 4, 20]),
    stepGapMs: percentiles([1, 1, 2]),
    stepsPerSec: 1000,
    drainMs: 30,
    peakRunning: 5,
    ratePerSec: 100,
    offeredStepsPerSec: 1000,
    load: { due: 100, accepted: 100, shed: 0, failed: 0, dropped: 0 },
    unfinished: 0,
    cpu: { engine: 40, workers: 30, postgres: 60 },
    engineErrors: 0,
    samples: [],
    ...overrides,
  };
}

describe("the capacity rule", () => {
  it("sustains a point that keeps up, whatever its latency", () => {
    expect(overloadReason(point({ dispatchLagMs: percentiles([5, 400]) }), 10_000)).toBeNull();
    expect(withinLatency(point({ dispatchLagMs: percentiles([5, 400]) }), 100)).toBe(false);
    expect(withinLatency(point(), 100)).toBe(true);
  });

  it.each([
    ["a backlog left after the drain", { unfinished: 3 }, /unfinished/],
    [
      "shed triggers",
      { load: { due: 100, accepted: 90, shed: 10, failed: 0, dropped: 0 } },
      /shed 10/,
    ],
    ["a backlog slow to clear", { drainMs: 4000 }, /backlog took 4000 ms/],
    ["an unmeasured drain", { drainMs: Number.NaN }, /backlog took/],
  ] as const)("calls %s over capacity", (_case, overrides, reason) => {
    expect(overloadReason(point(overrides), 10_000)).toMatch(reason);
  });
});

describe("the report", () => {
  it("names the engine as the limit when its single thread is saturated, and latency when nothing is", () => {
    expect(limitingFactor(point({ cpu: { engine: 97, workers: 50, postgres: 120 } }), 8)).toMatch(
      /^the engine process/,
    );
    expect(limitingFactor(point({ cpu: { engine: 30, workers: 20, postgres: 700 } }), 8)).toMatch(
      /^Postgres CPU/,
    );
    expect(limitingFactor(point(), 8)).toMatch(/^no CPU saturated/);
  });

  it("chooses round axes that cover the data", () => {
    expect(niceScale(870)).toEqual({ max: 1000, ticks: [0, 200, 400, 600, 800, 1000] });
    expect(niceScale(0).max).toBeGreaterThan(0);
  });

  it("writes one CSV row per point, with missing values empty", () => {
    const csv = toCsv([point(), point({ cpu: { engine: 1, workers: 1, postgres: null } })])
      .trim()
      .split("\n");
    expect(csv).toHaveLength(3);
    expect(csv[0]).toMatch(/^runs_per_sec,offered_steps_per_sec,achieved_steps_per_sec,/);
    expect(csv[2]?.split(",")[19]).toBe("");
  });

  it("draws both panels on one x axis, with the limit, a legend and a dark scheme", () => {
    const svg = renderChart(
      [point(), point({ ratePerSec: 200, offeredStepsPerSec: 2000, stepsPerSec: 1900 })],
      100,
      "t",
    );
    expect(svg).toContain("Achieved throughput (steps/s)");
    expect(svg).toContain("Enqueue-to-start latency (ms)");
    expect(svg).toContain("p99 limit 100 ms");
    expect(svg).toContain("prefers-color-scheme: dark");
    expect(svg.match(/<polyline/g)).toHaveLength(3);
  });
});

describe("the dirty marker", () => {
  it("ignores untracked output such as earlier results, and flags changed tracked files", async () => {
    const repo = await mkdtemp(join(tmpdir(), "spool-bench-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
      git("init", "-q");
      git(
        "-c",
        "user.email=bench@example.invalid",
        "-c",
        "user.name=bench",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      );
      await writeFile(join(repo, "code.ts"), "export {};\n");
      git("add", "code.ts");
      git(
        "-c",
        "user.email=bench@example.invalid",
        "-c",
        "user.name=bench",
        "commit",
        "-q",
        "-m",
        "code",
      );

      await writeFile(join(repo, "result.csv"), "a,b\n");
      expect(await hasUncommittedChanges(repo)).toBe(false);

      await writeFile(join(repo, "code.ts"), "export const changed = 1;\n");
      expect(await hasUncommittedChanges(repo)).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe("the harness against a real engine", () => {
  it("runs a point end to end and every triggered run finishes", async () => {
    const result = await runPoint({
      adminUrl: inject("adminDatabaseUrl"),
      ratePerSec: 20,
      durationMs: 3000,
      warmupMs: 1000,
      stepsPerRun: 5,
      stepMs: 0,
      // Two engines on one database, a worker on each, triggers in turn: the scale-out setup.
      engines: 2,
      workers: 2,
      concurrency: 16,
      drainTimeoutMs: 20_000,
      engineEnv: {},
      // Samples every second of the 3 s load: the soak's measurements, on a short run.
      sampleEveryMs: 1000,
      pgContainer: null,
    });

    expect(result.load).toMatchObject({ due: 60, accepted: 60, shed: 0, failed: 0, dropped: 0 });
    expect(result).toMatchObject({ runs: 60, succeeded: 60, unfinished: 0, engineErrors: 0 });
    expect(result.dispatchLagMs.count).toBeGreaterThan(0);
    expect(result.dispatchLagMs.p99).toBeGreaterThanOrEqual(result.dispatchLagMs.p50);
    expect(result.stepGapMs.count).toBe(result.dispatchLagMs.count * 4);
    expect(result.stepsPerSec).toBeGreaterThan(0);
    expect(result.cpu.engine).toBeGreaterThan(0);
    expect(result.samples.length).toBeGreaterThanOrEqual(2);
    expect(result.samples.some((sample) => sample.stepsPerSec > 0)).toBe(true);
    expect(result.samples.every((sample) => sample.tasksBytes > 0 && sample.stepsBytes > 0)).toBe(
      true,
    );
  });
});

describe("the agent-realistic sizing", () => {
  it("keeps the target running by Little's law, with a fifth more slots than runs", () => {
    // PRD: 10k runs of 10 steps, each 200 ms to 5 s: a 26 s mean run.
    const sizing = sizeAgentLoad({
      targetRunning: 10_000,
      stepsPerRun: 10,
      stepMinMs: 200,
      stepMaxMs: 5000,
    });
    expect(sizing.meanRunMs).toBe(26_000);
    expect(sizing.ratePerSec).toBeCloseTo(10_000 / 26, 6);
    expect(sizing.workers * sizing.slotsPerWorker).toBeGreaterThanOrEqual(12_000);
    expect(sizing.slotsPerWorker).toBeLessThanOrEqual(MAX_SLOTS_PER_WORKER);
    expect(sizing).toMatchObject({ workers: 12, slotsPerWorker: 1000 });
  });

  it.each([
    ["no runs", { targetRunning: 0, stepsPerRun: 1, stepMinMs: 1, stepMaxMs: 1 }],
    ["no steps", { targetRunning: 1, stepsPerRun: 0, stepMinMs: 1, stepMaxMs: 1 }],
    ["an inverted range", { targetRunning: 1, stepsPerRun: 1, stepMinMs: 5, stepMaxMs: 1 }],
    ["steps without work", { targetRunning: 1, stepsPerRun: 1, stepMinMs: 0, stepMaxMs: 0 }],
  ] as const)("refuses %s", (_case, workload) => {
    expect(() => sizeAgentLoad(workload)).toThrow(RangeError);
  });

  it("names the peak against the target, and runs left unfinished", () => {
    const workload = { targetRunning: 10, stepsPerRun: 1, stepMinMs: 1, stepMaxMs: 2 };
    expect(agentHeadline(point({ peakRunning: 9 }), workload)).toMatch(
      /^peak 9 runs running at once \(target 10\).*every run finished$/,
    );
    expect(agentHeadline(point({ unfinished: 4 }), workload)).toMatch(/4 runs unfinished/);
  });

  it("names the steps' work as the limit, with the CPU each part used", () => {
    expect(agentLimits(point(), 26_000)).toMatch(
      /^- the steps' own work \(a 26\.0 s mean run\).*engine 40% of a core, workers 30%, Postgres 60%\)\.$/,
    );
  });
});

describe("the agent-realistic scenario against a real engine", () => {
  it("carries about the target of runs at once, with steps of varied length", async () => {
    // A small version: 30 runs of 3 steps, each 100 to 300 ms, so a 600 ms mean run.
    const workload = { targetRunning: 30, stepsPerRun: 3, stepMinMs: 100, stepMaxMs: 300 };
    const sizing = sizeAgentLoad(workload);
    const result = await runPoint({
      adminUrl: inject("adminDatabaseUrl"),
      ratePerSec: sizing.ratePerSec,
      durationMs: 3000,
      warmupMs: 500,
      stepsPerRun: workload.stepsPerRun,
      stepMs: workload.stepMinMs,
      stepMaxMs: workload.stepMaxMs,
      engines: 1,
      workers: sizing.workers,
      concurrency: sizing.slotsPerWorker,
      drainTimeoutMs: 20_000,
      engineEnv: {},
      sampleEveryMs: null,
      pgContainer: null,
    });

    expect(result).toMatchObject({ runs: 150, succeeded: 150, unfinished: 0, engineErrors: 0 });
    // Fixed 100 ms steps (the range ignored) would halve the runs running at once; overhead
    // and a loaded machine only lengthen runs, up to the slots there are.
    expect(result.peakRunning).toBeGreaterThanOrEqual(20);
    expect(result.peakRunning).toBeLessThanOrEqual(sizing.workers * sizing.slotsPerWorker);
  });
});

describe("the events scenario", () => {
  it.each([
    ["one-name", 1],
    ["name-per-sender", 4],
  ] as const)("sends %s events, each answered one stored", async (naming, names) => {
    const result = await runEvents({
      adminUrl: inject("adminDatabaseUrl"),
      engineEnv: {},
      senders: 4,
      durationMs: 1000,
      naming,
    });

    expect(result).toMatchObject({ naming, senders: 4, failed: 0, engineErrors: 0, names });
    expect(result.sent).toBeGreaterThan(0);
    expect(result.stored).toBe(result.sent);
    expect(result.latencyMs.count).toBe(result.sent);
  });

  it("compares a hot name with a name per sender", () => {
    const result = (naming: EventsResult["naming"], eventsPerSec: number): EventsResult => ({
      naming,
      senders: 32,
      sent: 100,
      failed: 0,
      eventsPerSec,
      latencyMs: percentiles([1, 2, 3]),
      stored: 100,
      names: 1,
      engineErrors: 0,
    });
    expect(eventsHeadline([result("one-name", 500), result("name-per-sender", 2000)])).toMatch(
      /^32 senders: one-name: 500 events\/s.*name-per-sender: 2000 events\/s.*one name gets 25% of the spread rate$/,
    );
  });
});

describe("the fairness scenario against a real engine", () => {
  it("queues the backlog, starts every small tenant's run and measures both tenants", async () => {
    const result = await runFairness({
      adminUrl: inject("adminDatabaseUrl"),
      backlogRuns: 300,
      smallTenants: 3,
      smallRunsPerSec: 2,
      durationMs: 2000,
      startTimeoutMs: 30_000,
      stepsPerRun: 3,
      stepMs: 0,
      engines: 1,
      workers: 1,
      concurrency: 4,
      engineEnv: {},
    });

    expect(result.backlog).toMatchObject({ accepted: 300, shed: 0 });
    expect(result.small.load).toMatchObject({ due: 12, accepted: 12, shed: 0, failed: 0 });
    expect(result.small).toMatchObject({ runs: 12, unstarted: 0 });
    expect(result.small.lagMs.count).toBe(12);
    expect(result.noisy.stepsPerSec).toBeGreaterThan(0);
    expect(result.engineErrors).toBe(0);
    expect(fairnessHeadline(result)).toMatch(/^small tenants: p50 .* behind a 300-run backlog/);
  });
});

describe("the throughput ramp", () => {
  const settings: PointSettings = {
    adminUrl: "unused",
    durationMs: 10_000,
    warmupMs: 2000,
    stepsPerRun: 10,
    stepMs: 0,
    workers: 1,
    engines: 1,
    concurrency: 8,
    drainTimeoutMs: 1000,
    engineEnv: {},
    sampleEveryMs: null,
    pgContainer: null,
  };

  /** A fake engine: keeps up to 300 runs/s, fast up to 100, falls behind above 300. */
  function fakeRun(config: PointConfig): Promise<PointResult> {
    const rate = config.ratePerSec;
    return Promise.resolve(
      point({
        ratePerSec: rate,
        offeredStepsPerSec: rate * 10,
        stepsPerSec: rate * 10,
        dispatchLagMs: percentiles(rate <= 100 ? [5, 40] : [5, 400]),
        drainMs: rate <= 300 ? 50 : 5000,
      }),
    );
  }

  it("stops at the first rate it cannot sustain and names the best loads, measuring each point repeats times", async () => {
    const seen: number[] = [];
    const result = await throughput([50, 100, 200, 300, 400, 600], 100, {
      repeats: 3,
      log: () => undefined,
      point: settings,
      runPoint: (config) => {
        seen.push(config.ratePerSec);
        return fakeRun(config);
      },
    });

    expect(seen).toEqual([50, 50, 50, 100, 100, 100, 200, 200, 200, 300, 300, 300, 400, 400, 400]);
    expect(result.points.map((p) => p.ratePerSec)).toEqual([50, 100, 200, 300, 400]);
    expect(result.maxSustained?.ratePerSec).toBe(300);
    expect(result.maxWithinLatency?.ratePerSec).toBe(100);
    expect(result.stoppedBecause).toMatch(/backlog took 5000 ms/);
  });

  it("keeps the median of a point's repeats", async () => {
    const throughputs = [900, 1000, 950];
    const result = await throughput([100], 1000, {
      repeats: 3,
      log: () => undefined,
      point: settings,
      runPoint: (config) =>
        fakeRun(config).then((p) => ({ ...p, stepsPerSec: throughputs.shift() ?? 0 })),
    });
    expect(result.points[0]?.stepsPerSec).toBe(950);
  });

  it("writes the results of a ramp", async () => {
    const directory = await mkdtemp(join(tmpdir(), "spool-bench-"));
    try {
      const { points } = await throughput([10, 20], 100, {
        repeats: 1,
        log: () => undefined,
        point: settings,
        runPoint: fakeRun,
      });
      const meta: RunMeta = {
        scenario: "throughput",
        date: "2026-12-03T00:00:00.000Z",
        commit: "abc123",
        dirty: false,
        hardware: { cpu: "test", cores: 1, memoryGiB: 1, os: "test", dockerCpus: null },
        node: process.version,
        postgres: { server_version: "18" },
        settings: { repeats: 1 },
        notes: "",
      };
      const { directory: out } = await writeResults(directory, meta, points, 100, "test", [
        "run 1",
        "run 2",
      ]);
      expect((await readFile(join(out, "points.csv"), "utf8")).trim().split("\n")).toHaveLength(3);
      expect(await readFile(join(out, "chart.svg"), "utf8")).toMatch(/^<svg/);
      expect(await readFile(join(out, "summary.md"), "utf8")).toContain("## What limits it");
      expect(await readFile(join(out, "run.log"), "utf8")).toBe("run 1\nrun 2\n");

      const sample: Sample = {
        atSec: 30,
        stepsPerSec: 5000,
        tasksRows: 40,
        tasksBytes: 2 ** 20,
        tasksDeadTuples: 7,
        stepsBytes: 3 * 2 ** 20,
        runsBytes: 2 ** 20,
      };
      await writeSamples(out, [sample, { ...sample, atSec: 60, stepsPerSec: 4500 }]);
      expect((await readFile(join(out, "samples.csv"), "utf8")).trim().split("\n")).toHaveLength(3);
      const summary = await readFile(join(out, "summary.md"), "utf8");
      expect(summary).toContain("## Over time");
      expect(summary).toContain("first quarter of the run to the last: -10.0%");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the soak's drift", () => {
  const sample = (stepsPerSec: number): Sample => ({
    atSec: 0,
    stepsPerSec,
    tasksRows: 0,
    tasksBytes: 1,
    tasksDeadTuples: 0,
    stepsBytes: 1,
    runsBytes: 1,
  });

  it("compares the last quarter of the samples with the first", () => {
    expect(throughputDrift([100, 100, 100, 100, 90, 90, 80, 80].map(sample))).toBeCloseTo(-0.2, 6);
    expect(throughputDrift([100, 100, 100, 100].map(sample))).toBe(0);
    expect(throughputDrift([sample(100)])).toBeNaN();
  });
});
