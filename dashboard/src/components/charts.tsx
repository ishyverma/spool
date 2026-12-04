import type { ActivityBucket } from "@/lib/overview";
import type { RunStatus } from "@/lib/schema";
import { formatDuration } from "@/lib/timeline";

/** A small row of ticks: `on` of `total` filled, as in a stat card. */
export function Ticks({ on, total = 14 }: { readonly on: number; readonly total?: number }) {
  return (
    <div className="ticks" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} data-on={i < on} />
      ))}
    </div>
  );
}

/** Runs created per bucket, stacked by how they ended. */
export function ActivityChart({
  buckets,
  spanMs,
}: {
  readonly buckets: readonly ActivityBucket[];
  readonly spanMs: number;
}) {
  const peak = Math.max(1, ...buckets.map((b) => b.succeeded + b.failed + b.other));
  const pct = (n: number) => `${String((n / peak) * 100)}%`;
  return (
    <>
      <div className="bars" role="img" aria-label="Runs created over time, by outcome">
        {buckets.map((bucket) => (
          <div
            className="bar-stack"
            key={bucket.start}
            title={`${new Date(bucket.start).toLocaleString()}: ${String(bucket.succeeded)} succeeded, ${String(bucket.failed)} failed, ${String(bucket.other)} other`}
          >
            <div className="ok" style={{ height: pct(bucket.succeeded) }} />
            <div className="bad" style={{ height: pct(bucket.failed) }} />
            <div className="other" style={{ height: pct(bucket.other) }} />
          </div>
        ))}
      </div>
      <div className="axis num">
        <span>{formatDuration(spanMs)} ago</span>
        <span>now</span>
      </div>
    </>
  );
}

const STATUS_COLOR: Record<RunStatus, string> = {
  succeeded: "var(--ink)",
  failed: "var(--accent)",
  cancelled: "var(--faint)",
  running: "var(--info)",
  queued: "color-mix(in oklch, var(--info) 55%, transparent)",
  sleeping: "var(--warn)",
  waiting: "color-mix(in oklch, var(--warn) 55%, transparent)",
};

/** Runs by status as a ring, with the counts and shares beside it. */
export function StatusDonut({
  total,
  byStatus,
}: {
  readonly total: number;
  readonly byStatus: readonly { readonly status: RunStatus; readonly count: number }[];
}) {
  const radius = 64;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <div className="donut-wrap">
      <div className="donut">
        <svg viewBox="0 0 156 156" width="156" height="156" aria-hidden="true">
          <circle cx="78" cy="78" r={radius} fill="none" stroke="var(--sunken)" strokeWidth="14" />
          {byStatus.map(({ status, count }) => {
            const length = (count / Math.max(1, total)) * circumference;
            const segment = (
              <circle
                key={status}
                cx="78"
                cy="78"
                r={radius}
                fill="none"
                stroke={STATUS_COLOR[status]}
                strokeWidth="14"
                strokeDasharray={`${String(Math.max(0, length - 2))} ${String(circumference)}`}
                strokeDashoffset={-offset}
                transform="rotate(-90 78 78)"
              />
            );
            offset += length;
            return segment;
          })}
        </svg>
        <div className="donut-label">
          <strong className="num">{total}</strong>
          <span className="muted">runs</span>
        </div>
      </div>
      <ul className="breakdown">
        {byStatus.map(({ status, count }) => (
          <li key={status}>
            <span className="dot" style={{ color: STATUS_COLOR[status] }} />
            <span style={{ textTransform: "capitalize" }}>{status}</span>
            <span className="num">{count}</span>
            <span className="share num">{Math.round((count / Math.max(1, total)) * 100)}%</span>
          </li>
        ))}
        {byStatus.length === 0 && <li className="muted">No runs yet.</li>}
      </ul>
    </div>
  );
}
