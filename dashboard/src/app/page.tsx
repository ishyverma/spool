import Link from "next/link";
import { engineConfig, listRuns, RUN_STATUSES, type RunStatus } from "@/lib/spool";
import { StatusBadge } from "@/components/status-badge";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

function one(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  return text === undefined || text === "" ? undefined : text;
}

function isStatus(value: string | undefined): value is RunStatus {
  return RUN_STATUSES.some((status) => status === value);
}

/** Runs newest first (F16), filtered by tenant, workflow and status, a page at a time. */
export default async function RunsPage({ searchParams }: { readonly searchParams: Search }) {
  const search = await searchParams;
  const tenantId = one(search.tenant);
  const workflow = one(search.workflow);
  const status = one(search.status);
  const pageToken = one(search.after);
  const page = await listRuns(engineConfig(), {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(workflow === undefined ? {} : { workflow }),
    ...(isStatus(status) ? { status } : {}),
    ...(pageToken === undefined ? {} : { pageToken }),
    pageSize: 50,
  });
  const next = new URLSearchParams({
    ...(tenantId === undefined ? {} : { tenant: tenantId }),
    ...(workflow === undefined ? {} : { workflow }),
    ...(status === undefined ? {} : { status }),
    ...(page.nextPageToken === undefined ? {} : { after: page.nextPageToken }),
  });

  return (
    <>
      <h1>{status === "failed" ? "Failed runs" : "Runs"}</h1>
      <form className="filters" method="get">
        <input name="tenant" placeholder="tenant" defaultValue={tenantId} />
        <input name="workflow" placeholder="workflow" defaultValue={workflow} />
        <select name="status" defaultValue={status ?? ""}>
          <option value="">any status</option>
          {RUN_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button type="submit">Filter</button>
      </form>
      <div className="panel">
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
            {page.runs.map((run) => (
              <tr key={run.runId}>
                <td className="mono">
                  <Link href={`/runs/${run.runId}`}>{run.runId}</Link>
                </td>
                <td>{run.workflow}</td>
                <td>{run.tenantId}</td>
                <td>
                  <StatusBadge status={run.status} />
                </td>
                <td className="muted">{new Date(run.createdAt).toLocaleString()}</td>
              </tr>
            ))}
            {page.runs.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  No runs match.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {page.nextPageToken !== undefined && (
        <p>
          <Link href={`/?${next.toString()}`}>Older runs →</Link>
        </p>
      )}
    </>
  );
}
