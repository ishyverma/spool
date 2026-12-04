import { ChartColumn, ChartPie, CircleCheck, CircleX, Clock, ListTree, Loader } from "lucide-react";
import Link from "next/link";
import { ActivityChart, StatusDonut, Ticks } from "@/components/charts";
import { RunsTable } from "@/components/runs-table";
import { Topbar } from "@/components/topbar";
import { summarize } from "@/lib/overview";
import { engineConfig, listRuns } from "@/lib/spool";

export const dynamic = "force-dynamic";

/** The engine returns at most this many runs a page; the overview describes that sample. */
const SAMPLE = 200;
const ICON = { size: 16, strokeWidth: 1.5, nonScalingStroke: true } as const;

const count = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

function greeting(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/** How the latest runs are doing: counts, activity over time, and the newest runs. */
export default async function OverviewPage() {
  const page = await listRuns(engineConfig(), { pageSize: SAMPLE });
  const now = Date.now();
  const overview = summarize(page.runs, now);
  const { byGroup, total } = overview;
  const share = (n: number) => (total === 0 ? 0 : Math.round((n / total) * 14));
  const sample =
    page.nextPageToken === undefined ? "all runs" : `the latest ${String(SAMPLE)} runs`;

  const stats = [
    {
      label: "Runs",
      value: total,
      note: `${count(overview.workflows, "workflow", "workflows")} · ${count(overview.tenants, "tenant", "tenants")}`,
      icon: <ListTree {...ICON} />,
      on: 14,
    },
    {
      label: "Succeeded",
      value: byGroup.succeeded,
      note: "finished and recorded",
      icon: <CircleCheck {...ICON} />,
      on: share(byGroup.succeeded),
    },
    {
      label: "In flight",
      value: byGroup.active,
      note: "queued, running or parked",
      icon: <Loader {...ICON} />,
      on: share(byGroup.active),
    },
    {
      label: "Failed",
      value: byGroup.failed,
      note: `${String(byGroup.cancelled)} cancelled`,
      icon: <CircleX {...ICON} />,
      on: share(byGroup.failed),
      accent: byGroup.failed > 0,
    },
  ];

  return (
    <>
      <Topbar crumbs={[{ label: "Spool", href: "/" }, { label: "Overview" }]} />
      <div className="heading">
        <div>
          <p className="eyebrow">{greeting(new Date().getHours())}</p>
          <h1>Here’s how your runs are doing</h1>
          <p className="subtitle">
            Every step recorded, every failure kept. Figures cover {sample}.
          </p>
        </div>
        <Link className="button primary" href="/runs">
          <ListTree {...ICON} /> All runs
        </Link>
      </div>

      <div className="grid stats">
        {stats.map((stat) => (
          <div className={`panel stat${stat.accent === true ? " accent" : ""}`} key={stat.label}>
            <div className="stat-top">
              {stat.label}
              <span className="stat-icon">{stat.icon}</span>
            </div>
            <div className="stat-bottom">
              <div>
                <div className="stat-value num">{stat.value}</div>
                <div className="stat-note">{stat.note}</div>
              </div>
              <Ticks on={stat.on} />
            </div>
          </div>
        ))}
      </div>

      <div className="grid split">
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">
                <ChartColumn {...ICON} /> Run activity
              </h2>
              <p className="panel-sub">Runs created in the last day, by how they ended.</p>
            </div>
            <div className="legend">
              <span>
                <span className="dot" style={{ color: "var(--ink)" }} /> Succeeded
              </span>
              <span>
                <span className="dot" style={{ color: "var(--accent)" }} /> Failed
              </span>
              <span>
                <span className="dot" style={{ color: "var(--faint)" }} /> Other
              </span>
            </div>
          </div>
          <div className="panel-body">
            <ActivityChart buckets={overview.buckets} spanMs={overview.spanMs} />
          </div>
        </section>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2 className="panel-title">
                <ChartPie {...ICON} /> Runs by status
              </h2>
              <p className="panel-sub">Where each run stands now.</p>
            </div>
          </div>
          <div className="panel-body">
            <StatusDonut total={total} byStatus={overview.byStatus} />
          </div>
        </section>
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2 className="panel-title">
              <Clock {...ICON} /> Recent runs
            </h2>
            <p className="panel-sub">The newest runs across every tenant and workflow.</p>
          </div>
          <Link className="button" href="/runs">
            View all
          </Link>
        </div>
        <div style={{ paddingTop: 14 }}>
          <RunsTable runs={page.runs.slice(0, 8)} now={now} />
        </div>
      </section>
    </>
  );
}
