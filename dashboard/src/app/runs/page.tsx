import { ArrowRight, ListTree, SlidersHorizontal } from "lucide-react";
import Link from "next/link";
import { RunsTable } from "@/components/runs-table";
import { Topbar } from "@/components/topbar";
import { engineConfig, listRuns, RUN_STATUSES, type RunStatus } from "@/lib/spool";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;
const ICON = { size: 16, strokeWidth: 1.5, nonScalingStroke: true } as const;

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
  const failedView = status === "failed";

  return (
    <>
      <Topbar
        crumbs={[{ label: "Spool", href: "/" }, { label: failedView ? "Failed runs" : "Runs" }]}
      />
      <div className="heading">
        <div>
          <h1>{failedView ? "Failed runs" : "Runs"}</h1>
          <p className="subtitle">
            {failedView
              ? "The dead-letter view: runs that ran out of attempts or hit an error that retrying cannot fix."
              : "Every run, newest first. Open one to see its steps, retries and timeline."}
          </p>
        </div>
      </div>
      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">
            <ListTree {...ICON} /> {page.runs.length}
            {page.nextPageToken === undefined ? "" : "+"} runs
          </h2>
          <form className="filters" method="get">
            <input name="tenant" placeholder="Tenant" defaultValue={tenantId} aria-label="Tenant" />
            <input
              name="workflow"
              placeholder="Workflow"
              defaultValue={workflow}
              aria-label="Workflow"
            />
            <select name="status" defaultValue={status ?? ""} aria-label="Status">
              <option value="">Any status</option>
              {RUN_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <button className="button" type="submit">
              <SlidersHorizontal {...ICON} /> Filter
            </button>
          </form>
        </div>
        <div style={{ paddingTop: 14 }}>
          <RunsTable runs={page.runs} now={Date.now()} />
        </div>
        {page.nextPageToken !== undefined && (
          <div className="pager">
            <Link className="button" href={`/runs?${next.toString()}`}>
              Older runs <ArrowRight {...ICON} />
            </Link>
          </div>
        )}
      </section>
    </>
  );
}
