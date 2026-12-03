import { runPoint, type PointConfig, type PointResult } from "./point.js";
import { medianBy } from "./stats.js";

export type PointSettings = Omit<PointConfig, "ratePerSec">;

export interface ScenarioOptions {
  readonly point: PointSettings;
  /** Each point runs this many times and the median run (by throughput) is kept. */
  readonly repeats: number;
  readonly log: (line: string) => void;
  /** Measures one point; the real engine and workers unless a test supplies its own. */
  readonly runPoint?: (config: PointConfig) => Promise<PointResult>;
}

/**
 * Why a point is over capacity, or null when the engine kept up: every trigger accepted,
 * every run finished, and the backlog gone within max(1 s, 10% of the load's duration)
 * after the last trigger. Latency is judged separately (`withinLatency`): a point can keep
 * up and still miss the latency target.
 */
export function overloadReason(point: PointResult, durationMs: number): string | null {
  if (point.load.shed > 0 || point.load.failed > 0 || point.load.dropped > 0) {
    return `triggers not accepted (shed ${String(point.load.shed)}, failed ${String(point.load.failed)}, dropped ${String(point.load.dropped)})`;
  }
  if (point.unfinished !== 0) {
    return `${String(point.unfinished)} runs still unfinished after the drain`;
  }
  const allowedMs = Math.max(1000, durationMs / 10);
  if (!(point.drainMs <= allowedMs)) {
    return `backlog took ${point.drainMs.toFixed(0)} ms to clear after the load stopped (allowed ${allowedMs.toFixed(0)} ms)`;
  }
  return null;
}

/** Whether a point met the latency target (PRD: p99 enqueue-to-start under 100 ms). */
export function withinLatency(point: PointResult, p99LimitMs: number): boolean {
  return point.dispatchLagMs.p99 <= p99LimitMs;
}

async function measured(
  ratePerSec: number,
  options: ScenarioOptions,
): Promise<{ readonly median: PointResult; readonly all: readonly PointResult[] }> {
  const all: PointResult[] = [];
  for (let repeat = 1; repeat <= options.repeats; repeat++) {
    const result = await (options.runPoint ?? runPoint)({ ...options.point, ratePerSec });
    options.log(
      `${String(ratePerSec)} runs/s (#${String(repeat)}): ${result.stepsPerSec.toFixed(0)} steps/s, ` +
        `p99 start ${result.dispatchLagMs.p99.toFixed(1)} ms, p99 step ack ${result.stepGapMs.p99.toFixed(1)} ms, ` +
        `engine CPU ${result.cpu.engine.toFixed(0)}%`,
    );
    all.push(result);
  }
  return { median: medianBy(all, (r) => r.stepsPerSec), all };
}

export interface ThroughputResult {
  readonly points: readonly PointResult[];
  /** The highest point the engine kept up with, if any. */
  readonly maxSustained: PointResult | null;
  /** The highest kept-up point that also met the latency target, if any. */
  readonly maxWithinLatency: PointResult | null;
  /** Why the first point over capacity was over capacity, if the ramp reached one. */
  readonly stoppedBecause: string | null;
}

/**
 * PRD `throughput`: raises the trigger rate step by step until the engine no longer keeps
 * up, and reports the highest sustained steps per second, and the highest that also met
 * the p99 latency target.
 */
export async function throughput(
  rates: readonly number[],
  p99LimitMs: number,
  options: ScenarioOptions,
): Promise<ThroughputResult> {
  const points: PointResult[] = [];
  let maxSustained: PointResult | null = null;
  let maxWithinLatency: PointResult | null = null;
  for (const rate of rates) {
    const { median } = await measured(rate, options);
    points.push(median);
    const reason = overloadReason(median, options.point.durationMs);
    if (reason !== null) {
      options.log(`over capacity at ${String(rate)} runs/s: ${reason}`);
      return { points, maxSustained, maxWithinLatency, stoppedBecause: reason };
    }
    maxSustained = median;
    if (withinLatency(median, p99LimitMs)) maxWithinLatency = median;
  }
  return { points, maxSustained, maxWithinLatency, stoppedBecause: null };
}

/** PRD `latency`: fixed load at fractions (25/50/75%) of a known maximum throughput. */
export async function latency(
  maxStepsPerSec: number,
  fractions: readonly number[],
  options: ScenarioOptions,
): Promise<readonly PointResult[]> {
  const points: PointResult[] = [];
  for (const fraction of fractions) {
    const rate = Math.max(1, Math.round((fraction * maxStepsPerSec) / options.point.stepsPerRun));
    points.push((await measured(rate, options)).median);
  }
  return points;
}
