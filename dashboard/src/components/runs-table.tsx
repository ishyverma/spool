import Link from "next/link";
import { timeAgo } from "@/lib/overview";
import type { RunSummary } from "@/lib/schema";
import { StatusBadge } from "./status-badge";

/** Runs as rows: id, workflow, tenant, status and age, each linking to the run. */
export function RunsTable({
  runs,
  now,
}: {
  readonly runs: readonly RunSummary[];
  readonly now: number;
}) {
  if (runs.length === 0) return <p className="empty">No runs match.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Workflow</th>
            <th>Tenant</th>
            <th>Status</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={run.runId}>
              <td className="mono">
                <Link className="row-link" href={`/runs/${run.runId}`}>
                  {run.runId.slice(0, 8)}…{run.runId.slice(-4)}
                </Link>
                {run.replayOf !== undefined && (
                  <span className="tag" style={{ marginLeft: 8 }}>
                    replay
                  </span>
                )}
              </td>
              <td>{run.workflow}</td>
              <td className="muted">{run.tenantId}</td>
              <td>
                <StatusBadge status={run.status} />
              </td>
              <td className="muted num" title={new Date(run.createdAt).toLocaleString()}>
                {timeAgo(run.createdAt, now)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
