import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, type Logger } from "@spool/sdk";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startReaper, type Reaper } from "../../../engine/src/loops/reaper.js";
import { startWaker, type Waker } from "../../../engine/src/loops/waker.js";
import { createMetrics } from "../../../engine/src/observability/metrics.js";
import { runClient, transport } from "../../../engine/test/support/server.js";
import { waitFor } from "../../../engine/test/support/wait.js";
import {
  createTestDatabase,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "../../../sdk-ts/test/support/engine.js";
import { APPROVAL_EVENT, RESEARCH_AGENT, researchAgent } from "../src/agent.js";
import { ScriptedModel, type Model, type ModelTurn, type TurnRequest } from "../src/model.js";
import { FilePublisher } from "../src/tools.js";

let db: TestDatabase;
let engine: TestEngine;
let waker: Waker;
let reaper: Reaper;
let reports: string;
const workers: Worker[] = [];
const silentLoops = pino({ level: "silent" });
const quiet: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

beforeAll(async () => {
  db = await createTestDatabase();
  // A short lease, so a worker that goes away hands its run over within a second.
  engine = await TestEngine.start(db, { leaseMs: 1000 });
  waker = startWaker({
    sql: db.sql,
    intervalMs: 20,
    metrics: createMetrics(),
    logger: silentLoops,
  });
  reaper = startReaper({
    sql: db.sql,
    intervalMs: 50,
    metrics: createMetrics(),
    logger: silentLoops,
  });
  reports = await mkdtemp(join(tmpdir(), "spool-agent-reports-"));
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
});

afterAll(async () => {
  await reaper.stop();
  await waker.stop();
  await engine.stop();
  await db.drop();
  await rm(reports, { recursive: true, force: true });
});

/** Counts the calls that reach the model, so a test can prove none were repeated. */
class CountingModel implements Model {
  calls = 0;
  constructor(private readonly inner: Model = new ScriptedModel()) {}
  turn(request: TurnRequest): Promise<ModelTurn> {
    this.calls += 1;
    return this.inner.turn(request);
  }
}

/** Answers its first call, then hangs on the second until the run is stopped. */
class HangingModel extends CountingModel {
  readonly hanging = Promise.withResolvers<undefined>();
  override turn(request: TurnRequest): Promise<ModelTurn> {
    if (this.calls === 0) return super.turn(request);
    this.calls += 1;
    this.hanging.resolve(undefined);
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => {
        reject(request.signal.reason as Error);
      });
    });
  }
}

function startAgent(
  queue: string,
  model: Model,
  options: { approvalTimeout?: number; drainTimeoutMs?: number } = {},
): Worker {
  const worker = new Worker({
    transport: transport(engine.url),
    queue,
    logger: quiet,
    backoff: { baseMs: 10, capMs: 100 },
    drainTimeoutMs: options.drainTimeoutMs ?? 5000,
    workflows: [
      researchAgent({
        model,
        publisher: new FilePublisher(reports),
        approvalTimeout: options.approvalTimeout ?? 3_600_000,
      }),
    ],
  });
  worker.start();
  workers.push(worker);
  return worker;
}

async function waitForStatus(runId: string, status: string) {
  await waitFor(
    async () => (await runStatus(db, runId)).status === status,
    `run ${runId} to be ${status}`,
  );
}

function review(runId: string, approved: boolean) {
  return runClient(engine.url).sendEvent({
    tenantId: "t",
    name: APPROVAL_EVENT,
    payload: { runId, approved },
  });
}

async function journal(runId: string) {
  return db.sql<{ name: string; kind: string; model: string | null }[]>`
    SELECT name, kind, model FROM steps WHERE run_id = ${runId} ORDER BY seq`;
}

async function publishedFiles(runId: string): Promise<string[]> {
  return (await readdir(reports)).filter((file) => file.startsWith(runId));
}

describe("the research agent on Spool", () => {
  it("researches with a tool loop, waits for approval, then publishes the report once", async () => {
    const queue = `q-${randomUUID()}`;
    const model = new CountingModel();
    startAgent(queue, model);
    const runId = await engine.trigger(RESEARCH_AGENT, queue, { topic: "fencing lease" });

    await waitForStatus(runId, "waiting");
    expect((await review(runId, true)).resumed).toBe(1);
    await waitForStatus(runId, "succeeded");

    const { output } = await runStatus(db, runId);
    expect(output).toMatchObject({ topic: "fencing lease", decision: "approved" });
    const report =
      typeof output === "object" && output !== null && !Array.isArray(output)
        ? output.report
        : null;
    if (typeof report !== "string") throw new Error("the run returned no report");
    expect(report).toMatch(/^Report: .*Leases and fencing/s);
    expect(model.calls).toBe(2);
    expect(await journal(runId)).toEqual([
      { name: "agent#1", kind: "llm", model: ScriptedModel.NAME },
      { name: "tool#1.0:search_notes", kind: "run", model: null },
      { name: "agent#2", kind: "llm", model: ScriptedModel.NAME },
      { name: `(wait:${APPROVAL_EVENT})`, kind: "wait_event", model: null },
      { name: "publish", kind: "run", model: null },
    ]);
    const [file] = await publishedFiles(runId);
    expect(file).toBe(`${runId}_4.md`);
    expect(await readFile(join(reports, file ?? ""), "utf8")).toContain(report);
  });

  it("publishes nothing when the reviewer rejects the report", async () => {
    const queue = `q-${randomUUID()}`;
    startAgent(queue, new CountingModel());
    const runId = await engine.trigger(RESEARCH_AGENT, queue, { topic: "durable execution" });

    await waitForStatus(runId, "waiting");
    await review(runId, false);
    await waitForStatus(runId, "succeeded");

    expect((await runStatus(db, runId)).output).toMatchObject({
      decision: "rejected",
      publishedAt: null,
    });
    expect(await publishedFiles(runId)).toEqual([]);
  });

  it("lets an unreviewed report expire unpublished", async () => {
    const queue = `q-${randomUUID()}`;
    startAgent(queue, new CountingModel(), { approvalTimeout: 200 });
    const runId = await engine.trigger(RESEARCH_AGENT, queue, { topic: "idempotency keys" });

    await waitForStatus(runId, "succeeded");

    expect((await runStatus(db, runId)).output).toMatchObject({ decision: "expired" });
    expect(await publishedFiles(runId)).toEqual([]);
  });

  it("resumes on another worker after its worker goes away mid-graph, repeating no recorded model call", async () => {
    const queue = `q-${randomUUID()}`;
    const first = new HangingModel();
    const doomed = startAgent(queue, first, { drainTimeoutMs: 50 });
    const runId = await engine.trigger(RESEARCH_AGENT, queue, { topic: "skip locked queues" });

    // The first model call and the tool call are recorded; the second model call hangs.
    await first.hanging.promise;
    await doomed.stop();

    const second = new CountingModel();
    startAgent(queue, second);
    await waitForStatus(runId, "waiting");
    await review(runId, true);
    await waitForStatus(runId, "succeeded");

    // The second worker replayed agent#1 and the tool from the journal and called the
    // model only for the turn the first worker never finished.
    expect([first.calls, second.calls]).toEqual([2, 1]);
    const steps = await journal(runId);
    expect(steps.filter((step) => step.kind === "llm").map((step) => step.name)).toEqual([
      "agent#1",
      "agent#2",
    ]);
    expect(await publishedFiles(runId)).toHaveLength(1);
  });
});
