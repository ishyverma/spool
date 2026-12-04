import { readFile } from "node:fs/promises";
import { Histogram } from "prom-client";
import { describe, expect, it } from "vitest";
import { collectProcessMetrics, createMetrics } from "../../src/observability/metrics.js";

const DASHBOARD = new URL(
  "../../../deploy/observability/grafana/dashboards/spool.json",
  import.meta.url,
);
const DATASOURCES = new URL(
  "../../../deploy/observability/grafana/provisioning/datasources/datasources.yaml",
  import.meta.url,
);

interface Panel {
  readonly id: number;
  readonly type: string;
  readonly title: string;
  readonly gridPos: { readonly x: number; readonly w: number };
  readonly datasource?: { readonly uid: string };
  readonly targets?: readonly { readonly expr: string }[];
}

async function dashboard(): Promise<{ readonly panels: readonly Panel[] }> {
  // The committed file is the contract; its shape is checked by the assertions below.
  return JSON.parse(await readFile(DASHBOARD, "utf8")) as { panels: Panel[] };
}

/** Every metric name the engine serves, with a histogram's _bucket, _count and _sum. */
function servedNames(): Set<string> {
  const metrics = createMetrics();
  collectProcessMetrics(metrics);
  const names = new Set<string>();
  for (const metric of metrics.registry.getMetricsAsArray()) {
    names.add(metric.name);
    if (metric instanceof Histogram) {
      for (const suffix of ["_bucket", "_count", "_sum"]) names.add(metric.name + suffix);
    }
  }
  return names;
}

describe("the Grafana dashboard", () => {
  it("queries only metrics the engine serves", async () => {
    const served = servedNames();
    const { panels } = await dashboard();
    const queried = panels
      .flatMap((panel) => panel.targets ?? [])
      .flatMap((target) => target.expr.match(/\bspool_[a-z0-9_]+/g) ?? []);

    expect(queried.length).toBeGreaterThan(10);
    expect(queried.filter((name) => !served.has(name))).toEqual([]);
  });

  it("has unique panel ids, fits its grid, and uses the provisioned Prometheus", async () => {
    const { panels } = await dashboard();
    const datasources = await readFile(DATASOURCES, "utf8");

    expect(new Set(panels.map((p) => p.id)).size).toBe(panels.length);
    for (const panel of panels) {
      expect(panel.gridPos.x + panel.gridPos.w, panel.title).toBeLessThanOrEqual(24);
      if (panel.type !== "row") expect(panel.datasource?.uid, panel.title).toBe("prometheus");
    }
    expect(datasources).toMatch(/uid: prometheus\n/);
  });
});
