import type { RunDetail } from "./schema";

/** One bar of a run's timeline: a recorded step, or a failed attempt at one. */
export interface TimelineBar {
  readonly key: string;
  readonly seq: number;
  readonly name: string;
  /** run, llm, sleep, wait_event or rate for a recorded step; failed for an attempt. */
  readonly kind: string;
  readonly failed: boolean;
  /** Milliseconds from the run's creation. */
  readonly startMs: number;
  readonly endMs: number;
  /** Position and width as percentages of the timeline's span, for layout. */
  readonly left: number;
  readonly width: number;
}

export interface Timeline {
  readonly spanMs: number;
  readonly bars: readonly TimelineBar[];
}

/** Bars this narrow would vanish; they are drawn at this width, as a mark. */
const MIN_WIDTH_PERCENT = 0.4;

/**
 * Lays a run out in time, a Gantt bar per step attempt: each failed attempt in red, then
 * the step as recorded, in seq order. Times are relative to the run's creation, and the
 * span runs to the last finish, or to `now` while the run is still in progress, so a step
 * that is running still has room on the right. Sleeps and event waits span the time the
 * run was parked. A copied step of a replay keeps its
 * original times, which may come before the replay was created: those start at 0.
 */
export function layoutTimeline(detail: RunDetail, now: number): Timeline {
  const origin = Date.parse(detail.run.createdAt);
  const at = (iso: string) => Math.max(0, Date.parse(iso) - origin);
  const raw: Omit<TimelineBar, "left" | "width">[] = [];
  for (const attempt of detail.attempts) {
    raw.push({
      key: `a-${String(attempt.seq)}-${String(attempt.failure)}`,
      seq: attempt.seq,
      name: detail.steps.find((s) => s.seq === attempt.seq)?.name ?? `step ${String(attempt.seq)}`,
      kind: "failed",
      failed: true,
      startMs: at(attempt.startedAt),
      endMs: at(attempt.finishedAt),
    });
  }
  for (const [index, step] of detail.steps.entries()) {
    let start = at(step.startedAt);
    let end = step.finishedAt === undefined ? start : at(step.finishedAt);
    // A sleep is recorded when the run parks, and an event wait when it ends: each spans
    // the time the run was parked, up to the next step or back from the previous one.
    const next = detail.steps[index + 1];
    const previous = detail.steps[index - 1];
    if (step.kind === "sleep" && next !== undefined) end = Math.max(end, at(next.startedAt));
    if (step.kind === "wait_event" && previous?.finishedAt !== undefined) {
      start = Math.min(start, at(previous.finishedAt));
    }
    raw.push({
      key: `s-${String(step.seq)}`,
      seq: step.seq,
      name: step.name,
      kind: step.kind,
      failed: false,
      startMs: start,
      endMs: end,
    });
  }
  raw.sort((a, b) => a.seq - b.seq || a.startMs - b.startMs || Number(b.failed) - Number(a.failed));

  const finished = ["succeeded", "failed", "cancelled"].includes(detail.run.status);
  const lastEnd = Math.max(0, ...raw.map((bar) => bar.endMs));
  const spanMs = Math.max(1, finished ? lastEnd : Math.max(lastEnd, now - origin));
  const bars = raw.map((bar) => {
    const left = (bar.startMs / spanMs) * 100;
    const width = Math.max(MIN_WIDTH_PERCENT, ((bar.endMs - bar.startMs) / spanMs) * 100);
    return {
      ...bar,
      left: Math.min(left, 100 - MIN_WIDTH_PERCENT),
      width: Math.min(width, 100 - left),
    };
  });
  return { spanMs, bars };
}

/** A duration for people: 850 ms, 3.2 s, 4 min 10 s, 2 h 5 min. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${String(minutes)} min ${String(Math.round((ms % 60_000) / 1000))} s`;
  return `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;
}
