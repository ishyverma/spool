import type { RunStatus, RunSummary } from "./schema";

/** How runs are grouped on the overview: finished well, finished badly, or not yet. */
export type StatusGroup = "succeeded" | "failed" | "cancelled" | "active";

export function groupOf(status: RunStatus): StatusGroup {
  if (status === "succeeded" || status === "failed" || status === "cancelled") return status;
  return "active";
}

export interface ActivityBucket {
  /** Start of the bucket, ms since the epoch. */
  readonly start: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly other: number;
}

export interface Overview {
  readonly total: number;
  readonly byGroup: Readonly<Record<StatusGroup, number>>;
  /** Runs per status, most first, for the breakdown. */
  readonly byStatus: readonly { readonly status: RunStatus; readonly count: number }[];
  readonly buckets: readonly ActivityBucket[];
  /** The span the buckets cover, ms. */
  readonly spanMs: number;
  readonly workflows: number;
  readonly tenants: number;
}

/** The activity chart looks back at most this far, so one old run cannot flatten it. */
export const ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Figures for the overview from a sample of runs, the newest the engine returned: counts
 * by status, and creations over time in `bucketCount` equal buckets from the oldest run of
 * the last `windowMs` to `now`. The engine has no count endpoint, so every figure is about
 * the sample, and the page says so.
 */
export function summarize(
  runs: readonly RunSummary[],
  now: number,
  bucketCount = 24,
  windowMs = ACTIVITY_WINDOW_MS,
): Overview {
  const byGroup: Record<StatusGroup, number> = { succeeded: 0, failed: 0, cancelled: 0, active: 0 };
  const byStatus = new Map<RunStatus, number>();
  for (const run of runs) {
    byGroup[groupOf(run.status)] += 1;
    byStatus.set(run.status, (byStatus.get(run.status) ?? 0) + 1);
  }
  const recent = runs.filter((run) => Date.parse(run.createdAt) >= now - windowMs);
  const times = recent.map((run) => Date.parse(run.createdAt));
  const oldest = times.length === 0 ? now : Math.min(...times);
  const spanMs = Math.max(60_000, now - oldest);
  const width = spanMs / bucketCount;
  const buckets = Array.from({ length: bucketCount }, (_, i) => ({
    start: oldest + i * width,
    succeeded: 0,
    failed: 0,
    other: 0,
  }));
  recent.forEach((run, index) => {
    const at = times[index] ?? now;
    const bucket = buckets[Math.min(bucketCount - 1, Math.floor((at - oldest) / width))];
    if (bucket === undefined) return;
    if (run.status === "succeeded") bucket.succeeded += 1;
    else if (run.status === "failed") bucket.failed += 1;
    else bucket.other += 1;
  });
  return {
    total: runs.length,
    byGroup,
    byStatus: [...byStatus.entries()]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count),
    buckets,
    spanMs,
    workflows: new Set(runs.map((run) => run.workflow)).size,
    tenants: new Set(runs.map((run) => run.tenantId)).size,
  };
}

/** "3 min ago", "2 h ago", "4 d ago": for run lists. */
export function timeAgo(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return `${String(Math.round(hours / 24))} d ago`;
}
