import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseCpuTime } from "./stats.js";

const run = promisify(execFile);

/** Cumulative CPU seconds of each process, from `ps` (macOS and Linux). */
export async function cpuSeconds(pids: readonly number[]): Promise<Map<number, number>> {
  if (pids.length === 0) return new Map();
  const { stdout } = await run("ps", ["-o", "pid=,time=", "-p", pids.join(",")]);
  const seconds = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const [pid, time] = line.trim().split(/\s+/);
    if (pid !== undefined && time !== undefined) seconds.set(Number(pid), parseCpuTime(time));
  }
  return seconds;
}

/**
 * CPU used between two snapshots, as a percentage of one core: 100 means one core fully
 * busy. A Node process is single-threaded for JavaScript, so near 100 it is saturated.
 */
export function cpuPercent(
  before: ReadonlyMap<number, number>,
  after: ReadonlyMap<number, number>,
  pids: readonly number[],
  wallSeconds: number,
): number {
  let used = 0;
  for (const pid of pids) used += (after.get(pid) ?? 0) - (before.get(pid) ?? 0);
  return wallSeconds > 0 ? (100 * used) / wallSeconds : Number.NaN;
}

/**
 * Samples a Docker container's CPU (percent of one core, as `docker stats` reports it) once
 * a second until stopped, and returns the mean. Postgres in Docker Desktop runs in a VM,
 * where host `ps` cannot see its processes; this is the honest view available there.
 */
export function sampleContainerCpu(container: string): { stop(): Promise<number | null> } {
  const samples: number[] = [];
  // An object, so the loop re-reads it: a plain boolean would be narrowed to false.
  const state = { stopped: false };
  const loop = (async () => {
    while (!state.stopped) {
      try {
        const { stdout } = await run("docker", [
          "stats",
          "--no-stream",
          "--format",
          "{{.CPUPerc}}",
          container,
        ]);
        const value = Number.parseFloat(stdout.trim().replace("%", ""));
        if (Number.isFinite(value)) samples.push(value);
      } catch {
        // No such container or no Docker: reported as unknown, not as zero.
        return;
      }
    }
  })();
  return {
    async stop() {
      state.stopped = true;
      await loop;
      return samples.length === 0 ? null : samples.reduce((a, b) => a + b, 0) / samples.length;
    },
  };
}
