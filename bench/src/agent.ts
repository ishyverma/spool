import type { PointResult } from "./point.js";

/** The SDK's most slots per worker process (sdk-ts/src/worker.ts). */
export const MAX_SLOTS_PER_WORKER = 1000;

export interface AgentWorkload {
  /** Runs the scenario aims to keep running at once (PRD: 10k). */
  readonly targetRunning: number;
  readonly stepsPerRun: number;
  /** Each step's work is uniform in [stepMinMs, stepMaxMs] (PRD: 200 ms to 5 s). */
  readonly stepMinMs: number;
  readonly stepMaxMs: number;
}

export interface AgentSizing {
  /** Runs triggered per second. */
  readonly ratePerSec: number;
  /** The mean run's work, without Spool's overhead. */
  readonly meanRunMs: number;
  readonly workers: number;
  readonly slotsPerWorker: number;
}

/**
 * Sizes the agent-realistic load by Little's law: runs running = arrival rate × time per
 * run, so the rate that keeps `targetRunning` runs going is targetRunning / meanRunMs.
 * Every running run holds a worker slot while its step works, so the workers get a fifth
 * more slots than the target: a run's time varies, and so does the count around its mean.
 */
export function sizeAgentLoad(workload: AgentWorkload): AgentSizing {
  const { targetRunning, stepsPerRun, stepMinMs, stepMaxMs } = workload;
  if (!(targetRunning >= 1 && stepsPerRun >= 1 && stepMinMs >= 0 && stepMaxMs >= stepMinMs)) {
    throw new RangeError("the agent workload needs runs and steps, and stepMaxMs >= stepMinMs");
  }
  const meanRunMs = stepsPerRun * ((stepMinMs + stepMaxMs) / 2);
  if (meanRunMs === 0) throw new RangeError("the agent workload needs steps that take time");
  const slots = Math.ceil(targetRunning * 1.2);
  const workers = Math.ceil(slots / MAX_SLOTS_PER_WORKER);
  return {
    ratePerSec: (targetRunning * 1000) / meanRunMs,
    meanRunMs,
    workers,
    slotsPerWorker: Math.ceil(slots / workers),
  };
}

/**
 * One line for the result: how many runs the engine carried at once against the target,
 * what Spool added around the slow steps (enqueue-to-start and the gap between steps),
 * and whether every run finished.
 */
export function agentHeadline(point: PointResult, workload: AgentWorkload): string {
  const finished =
    point.unfinished === 0 && point.load.accepted === point.load.due
      ? "every run finished"
      : `${String(point.unfinished)} runs unfinished, ${String(point.load.due - point.load.accepted)} triggers not accepted`;
  return (
    `peak ${String(point.peakRunning)} runs running at once (target ${String(workload.targetRunning)}), ` +
    `enqueue-to-start p50 ${point.dispatchLagMs.p50.toFixed(1)} ms, ` +
    `p99 ${point.dispatchLagMs.p99.toFixed(1)} ms; between steps p50 ${point.stepGapMs.p50.toFixed(1)} ms, ` +
    `p99 ${point.stepGapMs.p99.toFixed(1)} ms; ${finished}`
  );
}

/**
 * What limits an agent-realistic point. Its load is sized to the steps' own work, so the
 * steps/s achieved follow the offered rate, not Spool's capacity, and they read lower than
 * offered because the span includes the climb to the target and the drain after the load.
 * What the point tests is whether Spool carries the runs without falling behind.
 */
export function agentLimits(point: PointResult, meanRunMs: number): string {
  const cpu =
    `engine ${point.cpu.engine.toFixed(0)}% of a core, workers ${point.cpu.workers.toFixed(0)}%` +
    (point.cpu.postgres === null ? "" : `, Postgres ${point.cpu.postgres.toFixed(0)}%`);
  return (
    `- the steps' own work (a ${(meanRunMs / 1000).toFixed(1)} s mean run): the rate is sized to it, ` +
    `so steps/s follow the offered load, not Spool's capacity, and read below it because they ` +
    `include the climb to the target and the drain (${(point.drainMs / 1000).toFixed(1)} s). ` +
    `No CPU saturated (${cpu}).`
  );
}
