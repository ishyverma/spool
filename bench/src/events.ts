import { mkdir, writeFile } from "node:fs/promises";
import { Agent } from "node:http";
import { join } from "node:path";
import { engineErrors } from "@spool/chaos/harness/engine";
import type { JsonProcess } from "@spool/chaos/harness/processes";
import { createBenchDatabase } from "./database.js";
import { post } from "./load.js";
import { startCluster, type PointConfig } from "./point.js";
import type { RunMeta } from "./report.js";
import { percentiles, type Percentiles } from "./stats.js";

/**
 * How events are named across the senders: all of them one name (a hot name, serialised by
 * its lock, D84) or each sender its own (the same work, free to run side by side).
 */
export type EventNaming = "one-name" | "name-per-sender";

export interface EventsConfig extends Pick<PointConfig, "adminUrl" | "engineEnv" | "keepDatabase"> {
  /** Senders, each sending its next event as soon as the last is answered. */
  readonly senders: number;
  readonly durationMs: number;
  readonly naming: EventNaming;
}

export interface EventsResult {
  readonly naming: EventNaming;
  readonly senders: number;
  readonly sent: number;
  readonly failed: number;
  readonly eventsPerSec: number;
  /** SendEvent round trips, as the senders saw them. */
  readonly latencyMs: Percentiles;
  /** Events the database kept: every answered send must be one. */
  readonly stored: number;
  /** Distinct event names the database kept: 1 for one name, `senders` for a name each. */
  readonly names: number;
  readonly engineErrors: number;
}

/**
 * Measures SendEvent with no runs waiting: closed-loop senders for `durationMs`, each
 * sending its next event when the last is answered. Sending and waiting for one name in
 * one tenant take that name's lock (D84), so with one name the sends run one at a time
 * and the rate is bounded by one transaction's length; with a name per sender they run
 * side by side. The pair of results is that lock's cost.
 */
export async function runEvents(config: EventsConfig): Promise<EventsResult> {
  const db = await createBenchDatabase(config.adminUrl);
  const processes: JsonProcess[] = [];
  try {
    const { engines } = await startCluster(
      db.url,
      { engines: 1, workers: 0, concurrency: 1, engineEnv: config.engineEnv },
      processes,
    );
    const [engine] = engines;
    if (engine === undefined) throw new RangeError("the events scenario needs an engine");
    const url = new URL(`${engine.url}/spool.v1.RunService/SendEvent`);
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${engine.apiKey}`,
    };
    const agent = new Agent({ keepAlive: true, maxSockets: config.senders });
    const latencies: number[] = [];
    let failed = 0;
    const started = performance.now();
    const sender = async (n: number) => {
      const name = config.naming === "one-name" ? "approval" : `approval-${String(n)}`;
      const body = JSON.stringify({ tenantId: "bench", name, payload: { sender: n } });
      while (performance.now() - started < config.durationMs) {
        const sentAt = performance.now();
        const status = await post(url, agent, headers, body).catch(() => 0);
        if (status >= 200 && status < 300) latencies.push(performance.now() - sentAt);
        else failed++;
      }
    };
    try {
      await Promise.all(Array.from({ length: config.senders }, (_, n) => sender(n)));
    } finally {
      agent.destroy();
    }
    const seconds = (performance.now() - started) / 1000;
    const [row] = await db.sql<{ count: number; names: number }[]>`
      SELECT count(*)::int AS count, count(DISTINCT name)::int AS names FROM events`;
    for (const process of processes) process.signal("SIGTERM");
    await Promise.all(processes.map((p) => p.exited));
    return {
      naming: config.naming,
      senders: config.senders,
      sent: latencies.length,
      failed,
      eventsPerSec: latencies.length / seconds,
      latencyMs: percentiles(latencies),
      stored: row?.count ?? Number.NaN,
      names: row?.names ?? Number.NaN,
      engineErrors: engineErrors(engine).length,
    };
  } finally {
    for (const process of processes) process.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    if (config.keepDatabase === true) {
      await db.sql.end();
      console.log(`kept the scenario's database: ${db.url}`);
    } else {
      await db.drop();
    }
  }
}

function line(result: EventsResult): string {
  const l = result.latencyMs;
  return (
    `${result.naming}: ${result.eventsPerSec.toFixed(0)} events/s, ` +
    `p50 ${l.p50.toFixed(1)} ms, p99 ${l.p99.toFixed(1)} ms`
  );
}

/** One line comparing a hot name with a name per sender. */
export function eventsHeadline(results: readonly EventsResult[]): string {
  const hot = results.find((r) => r.naming === "one-name");
  const spread = results.find((r) => r.naming === "name-per-sender");
  const ratio =
    hot === undefined || spread === undefined || hot.eventsPerSec === 0
      ? ""
      : `; one name gets ${((hot.eventsPerSec / spread.eventsPerSec) * 100).toFixed(0)}% of the spread rate`;
  return `${String(results[0]?.senders ?? 0)} senders: ${results.map(line).join("; ")}${ratio}`;
}

/** Writes `summary.md`, `result.json`, `meta.json` and `run.log` for one events run. */
export async function writeEventsResults(
  root: string,
  meta: RunMeta,
  results: readonly EventsResult[],
  logLines: readonly string[],
): Promise<string> {
  const directory = join(
    root,
    `${meta.date.slice(0, 10)}-${meta.scenario}-${meta.commit}${meta.dirty ? "-dirty" : ""}`,
  );
  await mkdir(directory, { recursive: true });
  const rows = results.map(
    (r) =>
      `| ${r.naming} | ${r.eventsPerSec.toFixed(0)} | ${r.latencyMs.p50.toFixed(1)} | ${r.latencyMs.p95.toFixed(1)} | ${r.latencyMs.p99.toFixed(1)} | ${r.latencyMs.max.toFixed(1)} | ${String(r.sent)} | ${String(r.stored)} | ${String(r.failed)} |`,
  );
  const summary = `# ${meta.scenario}: ${eventsHeadline(results)}

Commit \`${meta.commit}\`${meta.dirty ? " (with uncommitted changes)" : ""}, ${meta.date}.
${meta.hardware.cpu}, ${String(meta.hardware.cores)} cores, ${String(meta.hardware.memoryGiB)} GiB, ${meta.hardware.os}; Node ${meta.node}; PostgreSQL ${meta.postgres.server_version ?? "?"}.
${meta.notes === "" ? "" : `\n${meta.notes}\n`}
SendEvent with no runs waiting, ${String(results[0]?.senders ?? 0)} closed-loop senders for ${(Number(meta.settings.durationMs) / 1000).toFixed(0)} s per naming, one engine. Latency is each send's round trip as its sender saw it.

| Naming | Events/s | p50 ms | p95 ms | p99 ms | max ms | Answered | Stored | Failed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join("\n")}
`;
  await writeFile(join(directory, "summary.md"), summary);
  await writeFile(join(directory, "result.json"), `${JSON.stringify(results, null, 2)}\n`);
  await writeFile(join(directory, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  if (logLines.length > 0) await writeFile(join(directory, "run.log"), `${logLines.join("\n")}\n`);
  return directory;
}
