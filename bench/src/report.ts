import { execFile } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { cpus, platform, release, arch, totalmem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PointResult } from "./point.js";
import { throughputDrift, type Sample } from "./sampler.js";
import { csvLine } from "./stats.js";

const run = promisify(execFile);

/** Everything needed to reproduce or discount a result (PRD benchmark rules). */
export interface RunMeta {
  readonly scenario: string;
  readonly date: string;
  readonly commit: string;
  /** True when the working tree had uncommitted changes: the commit alone does not describe the code. */
  readonly dirty: boolean;
  readonly hardware: {
    readonly cpu: string;
    readonly cores: number;
    readonly memoryGiB: number;
    readonly os: string;
    /** CPUs Docker may use, when Postgres runs in Docker (a VM on macOS). */
    readonly dockerCpus: number | null;
  };
  readonly node: string;
  readonly postgres: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, string | number>>;
  readonly notes: string;
}

/**
 * Whether tracked files differ from HEAD, so the commit alone does not describe the code
 * that ran. Untracked files are ignored: earlier results written under bench/results are
 * output, not code.
 */
export async function hasUncommittedChanges(cwd: string): Promise<boolean> {
  const { stdout } = await run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd });
  return stdout.trim().length > 0;
}

export async function collectMeta(
  scenario: string,
  postgres: Readonly<Record<string, string>>,
  settings: Readonly<Record<string, string | number>>,
  pgContainer: string | null,
): Promise<RunMeta> {
  const git = async (...args: string[]) => (await run("git", args)).stdout.trim();
  const [first] = cpus();
  let dockerCpus: number | null = null;
  if (pgContainer !== null) {
    try {
      dockerCpus = Number((await run("docker", ["info", "--format", "{{.NCPU}}"])).stdout.trim());
    } catch {
      dockerCpus = null;
    }
  }
  return {
    scenario,
    date: new Date().toISOString(),
    commit: await git("rev-parse", "--short=12", "HEAD"),
    dirty: await hasUncommittedChanges(process.cwd()),
    hardware: {
      cpu: first?.model ?? "unknown",
      cores: cpus().length,
      memoryGiB: Math.round(totalmem() / 2 ** 30),
      os: `${platform()} ${release()} ${arch()}`,
      dockerCpus,
    },
    node: process.version,
    postgres,
    settings,
    notes: process.env.BENCH_NOTES ?? "",
  };
}

const COLUMNS = [
  "runs_per_sec",
  "offered_steps_per_sec",
  "achieved_steps_per_sec",
  "start_p50_ms",
  "start_p95_ms",
  "start_p99_ms",
  "start_max_ms",
  "step_ack_p50_ms",
  "step_ack_p99_ms",
  "step_ack_max_ms",
  "drain_ms",
  "runs",
  "succeeded",
  "unfinished",
  "shed",
  "failed",
  "dropped",
  "engine_cpu_pct",
  "workers_cpu_pct",
  "postgres_cpu_pct",
  "engine_errors",
  "peak_running_runs",
];

export function toCsv(points: readonly PointResult[]): string {
  const rows = points.map((p) =>
    csvLine([
      p.ratePerSec,
      p.offeredStepsPerSec,
      round(p.stepsPerSec, 1),
      round(p.dispatchLagMs.p50, 2),
      round(p.dispatchLagMs.p95, 2),
      round(p.dispatchLagMs.p99, 2),
      round(p.dispatchLagMs.max, 2),
      round(p.stepGapMs.p50, 2),
      round(p.stepGapMs.p99, 2),
      round(p.stepGapMs.max, 2),
      round(p.drainMs, 0),
      p.runs,
      p.succeeded,
      p.unfinished,
      p.load.shed,
      p.load.failed,
      p.load.dropped,
      round(p.cpu.engine, 1),
      round(p.cpu.workers, 1),
      p.cpu.postgres === null ? null : round(p.cpu.postgres, 1),
      p.engineErrors,
      p.peakRunning,
    ]),
  );
  return `${[csvLine(COLUMNS), ...rows].join("\n")}\n`;
}

/**
 * The resource that most plausibly limits a point, from CPU over the load window. One
 * engine process runs JavaScript on one thread, so near 100% of a core it is saturated;
 * Postgres in Docker can use every CPU Docker has. Below both, the limit is latency
 * (round trips and commits per step), not a busy CPU.
 */
export function limitingFactor(point: PointResult, dockerCpus: number | null): string {
  const engine = point.cpu.engine;
  const pg = point.cpu.postgres;
  if (engine >= 85) {
    return `the engine process: ${engine.toFixed(0)}% of a core on its single JavaScript thread`;
  }
  if (pg !== null && dockerCpus !== null && pg >= 85 * dockerCpus) {
    return `Postgres CPU: ${pg.toFixed(0)}% across ${String(dockerCpus)} Docker CPUs`;
  }
  const pgText = pg === null ? "Postgres CPU not measured" : `Postgres ${pg.toFixed(0)}%`;
  return `no CPU saturated (engine ${engine.toFixed(0)}% of a core, ${pgText}): bound by per-step round trips and commit latency`;
}

function round(value: number, digits: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : Number.NaN;
}

// ---- chart -------------------------------------------------------------------------

interface Scale {
  readonly max: number;
  readonly ticks: readonly number[];
}

/** Axis from 0 to a round number at or above `max`, with about five round ticks. */
export function niceScale(max: number): Scale {
  const target = max > 0 ? max : 1;
  const raw = target / 5;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * magnitude >= raw) ?? 10) * magnitude;
  const top = Math.ceil(target / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= top + step / 2; t += step) ticks.push(Number(t.toPrecision(12)));
  return { max: top, ticks };
}

const WIDTH = 720;
const PANEL = 240;
const MARGIN = { left: 64, right: 96, top: 44, bottom: 40, gap: 64 };

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fmt(value: number): string {
  return value >= 1000 ? `${String(Math.round(value / 100) / 10)}k` : String(value);
}

/**
 * Two panels on one x axis (offered load), never one panel with two y scales: achieved
 * throughput against offered (with the y = x line a perfect system would follow), and
 * enqueue-to-start p50 and p99 against the latency limit. Light and dark colours are both
 * chosen (validated palette slots 1 and 2), switched by prefers-color-scheme.
 */
export function renderChart(
  points: readonly PointResult[],
  p99LimitMs: number,
  title: string,
): string {
  const sorted = points.toSorted((a, b) => a.offeredStepsPerSec - b.offeredStepsPerSec);
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right;
  const height = MARGIN.top + PANEL + MARGIN.gap + PANEL + MARGIN.bottom;
  const xMax = Math.max(...sorted.map((p) => p.offeredStepsPerSec), 1);
  const x = niceScale(xMax);
  const throughputMax = Math.max(xMax, ...sorted.map((p) => p.stepsPerSec));
  const y1 = niceScale(throughputMax);
  const latencyMax = Math.max(
    p99LimitMs,
    ...sorted.map((p) => p.dispatchLagMs.p99).filter(Number.isFinite),
  );
  const y2 = niceScale(latencyMax * 1.1);
  const top1 = MARGIN.top;
  const top2 = MARGIN.top + PANEL + MARGIN.gap;
  const px = (value: number) => MARGIN.left + (value / x.max) * plotWidth;
  const py = (value: number, scale: Scale, top: number) =>
    top + PANEL - (value / scale.max) * PANEL;
  const parts: string[] = [];

  const panel = (scale: Scale, top: number, yTitle: string, panelTitle: string) => {
    parts.push(
      `<text class="title" x="${String(MARGIN.left)}" y="${String(top - 18)}">${escapeXml(panelTitle)}</text>`,
    );
    for (const tick of scale.ticks) {
      const y = py(tick, scale, top);
      parts.push(
        `<line class="grid" x1="${String(MARGIN.left)}" x2="${String(MARGIN.left + plotWidth)}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`,
        `<text class="tick" x="${String(MARGIN.left - 8)}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmt(tick)}</text>`,
      );
    }
    for (const tick of x.ticks) {
      parts.push(
        `<text class="tick" x="${px(tick).toFixed(1)}" y="${String(top + PANEL + 18)}" text-anchor="middle">${fmt(tick)}</text>`,
      );
    }
    parts.push(
      `<line class="axis" x1="${String(MARGIN.left)}" x2="${String(MARGIN.left + plotWidth)}" y1="${String(top + PANEL)}" y2="${String(top + PANEL)}"/>`,
      `<text x="${String(MARGIN.left - 52)}" y="${String(top + PANEL / 2)}" transform="rotate(-90 ${String(MARGIN.left - 52)} ${String(top + PANEL / 2)})" text-anchor="middle">${escapeXml(yTitle)}</text>`,
    );
  };

  const series = (
    values: readonly (readonly [number, number])[],
    scale: Scale,
    top: number,
    cls: string,
    shape: "circle" | "square",
    label: string,
  ) => {
    const coords = values
      .filter(([, v]) => Number.isFinite(v))
      .map(([xv, yv]) => [px(xv), py(Math.min(yv, scale.max), scale, top)] as const);
    if (coords.length === 0) return;
    parts.push(
      `<polyline class="line ${cls}" points="${coords.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ")}"/>`,
    );
    for (const [a, b] of coords) {
      parts.push(
        shape === "circle"
          ? `<circle class="mark ${cls}" cx="${a.toFixed(1)}" cy="${b.toFixed(1)}" r="4"/>`
          : `<rect class="mark ${cls}" x="${(a - 4).toFixed(1)}" y="${(b - 4).toFixed(1)}" width="8" height="8" rx="1"/>`,
      );
    }
    const last = coords.at(-1);
    if (last !== undefined) {
      parts.push(
        `<text class="label" x="${(last[0] + 10).toFixed(1)}" y="${(last[1] + 4).toFixed(1)}">${escapeXml(label)}</text>`,
      );
    }
  };

  // Panel 1: throughput. One series, named by the panel title; y = x is the reference.
  panel(y1, top1, "steps / s", "Achieved throughput (steps/s)");
  parts.push(
    `<line class="ref" x1="${px(0).toFixed(1)}" y1="${py(0, y1, top1).toFixed(1)}" x2="${px(Math.min(x.max, y1.max)).toFixed(1)}" y2="${py(Math.min(x.max, y1.max), y1, top1).toFixed(1)}"/>`,
    `<text x="${(px(Math.min(x.max, y1.max)) - 4).toFixed(1)}" y="${(py(Math.min(x.max, y1.max), y1, top1) - 8).toFixed(1)}" text-anchor="end">offered (y = x)</text>`,
  );
  series(
    sorted.map((p) => [p.offeredStepsPerSec, p.stepsPerSec]),
    y1,
    top1,
    "s1",
    "circle",
    "achieved",
  );

  // Panel 2: latency against the limit.
  panel(y2, top2, "ms", "Enqueue-to-start latency (ms)");
  const limitY = py(p99LimitMs, y2, top2);
  parts.push(
    `<line class="ref" x1="${String(MARGIN.left)}" x2="${String(MARGIN.left + plotWidth)}" y1="${limitY.toFixed(1)}" y2="${limitY.toFixed(1)}"/>`,
    `<text x="${String(MARGIN.left + 4)}" y="${(limitY - 6).toFixed(1)}">p99 limit ${String(p99LimitMs)} ms</text>`,
  );
  series(
    sorted.map((p) => [p.offeredStepsPerSec, p.dispatchLagMs.p50]),
    y2,
    top2,
    "s1",
    "circle",
    "p50",
  );
  series(
    sorted.map((p) => [p.offeredStepsPerSec, p.dispatchLagMs.p99]),
    y2,
    top2,
    "s2",
    "square",
    "p99",
  );
  // Legend for the two latency series, so identity is never colour alone.
  const legendY = top2 - 18;
  const legendX = MARGIN.left + plotWidth - 150;
  parts.push(
    `<circle class="mark s1" cx="${String(legendX)}" cy="${String(legendY - 4)}" r="4"/>`,
    `<text x="${String(legendX + 10)}" y="${String(legendY)}">p50</text>`,
    `<rect class="mark s2" x="${String(legendX + 56)}" y="${String(legendY - 8)}" width="8" height="8" rx="1"/>`,
    `<text x="${String(legendX + 70)}" y="${String(legendY)}">p99</text>`,
  );
  parts.push(
    `<text x="${String(MARGIN.left + plotWidth / 2)}" y="${String(height - 8)}" text-anchor="middle">offered load (steps/s)</text>`,
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(WIDTH)} ${String(height)}" width="${String(WIDTH)}" height="${String(height)}" role="img" aria-labelledby="chart-title">
<title id="chart-title">${escapeXml(title)}</title>
<style>
svg { --surface:#ffffff; --ink:#191919; --ink2:#666666; --grid:#e7e7e7; --axis:#c2c2c2; --s1:#257de0; --s2:#f47230; }
@media (prefers-color-scheme: dark) { svg { --surface:#191919; --ink:#efefef; --ink2:#9c9c9c; --grid:#303030; --axis:#474747; --s1:#338ced; --s2:#e76624; } }
text { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 12px; fill: var(--ink2); }
.title, .label { fill: var(--ink); }
.title { font-size: 14px; font-weight: 600; }
.tick { font-variant-numeric: tabular-nums; }
.grid { stroke: var(--grid); stroke-width: 1; }
.axis { stroke: var(--axis); stroke-width: 1; }
.ref { stroke: var(--ink2); stroke-width: 1; stroke-dasharray: 4 4; }
.line { fill: none; stroke-width: 2; stroke-linejoin: round; }
.line.s1 { stroke: var(--s1); } .line.s2 { stroke: var(--s2); }
.mark { stroke: var(--surface); stroke-width: 2; }
.mark.s1 { fill: var(--s1); } .mark.s2 { fill: var(--s2); }
</style>
<rect width="100%" height="100%" fill="var(--surface)"/>
${parts.join("\n")}
</svg>
`;
}

/** A rate for people: whole numbers as they are, others to one decimal. */
function rate(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function summaryTable(points: readonly PointResult[]): string {
  const header =
    "| runs/s | offered steps/s | achieved steps/s | start p50 | p95 | p99 | max | step ack p50 | p99 | engine CPU | workers CPU | Postgres CPU |\n" +
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
  const ms = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1)} ms` : "–");
  const rows = points.map(
    (p) =>
      `| ${rate(p.ratePerSec)} | ${rate(p.offeredStepsPerSec)} | ${p.stepsPerSec.toFixed(0)} | ${ms(p.dispatchLagMs.p50)} | ${ms(p.dispatchLagMs.p95)} | ${ms(p.dispatchLagMs.p99)} | ${ms(p.dispatchLagMs.max)} | ${ms(p.stepGapMs.p50)} | ${ms(p.stepGapMs.p99)} | ${p.cpu.engine.toFixed(0)}% | ${p.cpu.workers.toFixed(0)}% | ${p.cpu.postgres === null ? "–" : `${p.cpu.postgres.toFixed(0)}%`} |`,
  );
  return [header, ...rows].join("\n");
}

export interface ResultFiles {
  readonly directory: string;
}

/**
 * Writes one scenario's results to `bench/results/<date>-<scenario>-<commit>/`: the raw
 * points (CSV), the run's hardware and settings (JSON), the chart (SVG), a summary
 * (Markdown) whose table is the chart's data in text, and the log of every run (the CSV
 * keeps only each point's median).
 */
export async function writeResults(
  root: string,
  meta: RunMeta,
  points: readonly PointResult[],
  p99LimitMs: number,
  headline: string,
  /** Every line the scenario logged, one per run of each point, kept as `run.log`. */
  logLines: readonly string[] = [],
  /** What limits each point, when the scenario knows better than CPU can tell (agent-realistic). */
  limits?: readonly string[],
): Promise<ResultFiles> {
  const directory = join(
    root,
    `${meta.date.slice(0, 10)}-${meta.scenario}-${meta.commit}${meta.dirty ? "-dirty" : ""}`,
  );
  await mkdir(directory, { recursive: true });
  const limiting =
    limits ??
    points.map(
      (p) =>
        `- ${rate(p.offeredStepsPerSec)} steps/s offered: ${limitingFactor(p, meta.hardware.dockerCpus)}`,
    );
  const summary = `# ${meta.scenario}: ${headline}

Commit \`${meta.commit}\`${meta.dirty ? " (with uncommitted changes)" : ""}, ${meta.date}.
${meta.hardware.cpu}, ${String(meta.hardware.cores)} cores, ${String(meta.hardware.memoryGiB)} GiB, ${meta.hardware.os}; Node ${meta.node}; PostgreSQL ${meta.postgres.server_version ?? "?"}${meta.hardware.dockerCpus === null ? "" : ` in Docker (${String(meta.hardware.dockerCpus)} CPUs)`}.
${meta.notes === "" ? "" : `\n${meta.notes}\n`}
![${meta.scenario}](chart.svg)

${summaryTable(points)}

Latency is enqueue-to-start: from the trigger's commit to the first step's start, both on the database clock. Throughput is every recorded step over the time from the first trigger to the last step's finish. CPU is percent of one core over the load window. ${meta.settings.repeats === 1 ? "The point ran once." : `Each point is the median of ${String(meta.settings.repeats ?? 1)} runs by throughput.`}

## What limits it

${limiting.join("\n")}

Settings: ${Object.entries(meta.settings)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(", ")}.
Postgres: ${Object.entries(meta.postgres)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ")}.
`;
  await writeFile(join(directory, "points.csv"), toCsv(points));
  await writeFile(join(directory, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  await writeFile(
    join(directory, "chart.svg"),
    renderChart(points, p99LimitMs, `${meta.scenario}: ${headline}`),
  );
  await writeFile(join(directory, "summary.md"), summary);
  if (logLines.length > 0) await writeFile(join(directory, "run.log"), `${logLines.join("\n")}\n`);
  return { directory };
}

function mib(bytes: number): string {
  return `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}

/**
 * The soak's samples: `samples.csv`, and a section of the summary with the samples as a
 * table and the throughput drift from the first quarter of the run to the last.
 */
export async function writeSamples(directory: string, samples: readonly Sample[]): Promise<void> {
  const rows = samples.map((s) =>
    csvLine([
      s.atSec,
      round(s.stepsPerSec, 1),
      s.tasksRows,
      s.tasksBytes,
      s.tasksDeadTuples,
      s.stepsBytes,
      s.runsBytes,
    ]),
  );
  const header = csvLine([
    "at_sec",
    "steps_per_sec",
    "tasks_rows",
    "tasks_bytes",
    "tasks_dead_tuples",
    "steps_bytes",
    "runs_bytes",
  ]);
  await writeFile(join(directory, "samples.csv"), `${[header, ...rows].join("\n")}\n`);
  const drift = throughputDrift(samples);
  const table = [
    "| at | steps/s | tasks rows | tasks size | tasks dead tuples | steps size | runs size |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...samples.map(
      (s) =>
        `| ${String(s.atSec)} s | ${s.stepsPerSec.toFixed(0)} | ${String(s.tasksRows)} | ${mib(s.tasksBytes)} | ${String(s.tasksDeadTuples)} | ${mib(s.stepsBytes)} | ${mib(s.runsBytes)} |`,
    ),
  ].join("\n");
  const section = `
## Over time

Throughput from the first quarter of the run to the last: ${Number.isNaN(drift) ? "not enough samples" : `${(drift * 100).toFixed(1)}%`}.

${table}
`;
  await appendFile(join(directory, "summary.md"), section);
}
