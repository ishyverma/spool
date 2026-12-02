import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import postgres from "postgres";
import { isWorkerEvent, STEPS, WORKFLOW, type WorkerEvent } from "./events.js";
import { startFakeApi, type FakeApi } from "./fake-api.js";
import { JsonProcess, waitUntil } from "./processes.js";

// The same from src/ (tests) and dist/ (make demo): both are two levels below the package.
const packageRoot = new URL("../../", import.meta.url);
const ENGINE_ENTRY = fileURLToPath(new URL("../engine/dist/main.js", packageRoot));
const WORKER_ENTRY = fileURLToPath(new URL("dist/kill-demo/worker.js", packageRoot));

export interface DemoOptions {
  readonly databaseUrl: string;
  /** How long each step takes; the victim is killed during the second. */
  readonly stepMs?: number;
  readonly leaseSeconds?: number;
  /** Receives the story as it happens, one line at a time. */
  readonly narrate?: (line: string) => void;
}

export interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface DemoResult {
  readonly runId: string;
  readonly checks: readonly Check[];
  /** From the kill to the second worker starting its attempt at the run. */
  readonly recoveryMs: number;
  readonly events: readonly WorkerEvent[];
}

interface EngineLog {
  readonly level: number;
  readonly msg: string;
  readonly url?: string;
}

function isEngineLog(value: unknown): value is EngineLog {
  return typeof value === "object" && value !== null && "level" in value && "msg" in value;
}

type EventOf<K extends WorkerEvent["event"]> = Extract<WorkerEvent, { event: K }>;

/** A line predicate for one kind of worker event, optionally with a condition on it. */
function isEvent<K extends WorkerEvent["event"]>(
  kind: K,
  matches: (event: EventOf<K>) => boolean = () => true,
) {
  return (line: unknown): line is EventOf<K> =>
    // TypeScript cannot narrow a union by a generic discriminant; the check makes it true.
    isWorkerEvent(line) && line.event === kind && matches(line as EventOf<K>);
}

/**
 * The M2 demo: a run survives `kill -9` of its worker. Starts an engine and a worker, triggers
 * a three-step run, kills the worker with SIGKILL in the middle of the second step, starts a
 * second worker, and checks against the database and both workers' output that the run
 * finished once, the recorded step was replayed rather than executed again, and the
 * interrupted step ran again (execution is at least once).
 */
export async function runKillDemo(options: DemoOptions): Promise<DemoResult> {
  const stepMs = options.stepMs ?? 1500;
  const leaseSeconds = options.leaseSeconds ?? 2;
  const started = Date.now();
  const say = (line: string) => {
    const at = ((Date.now() - started) / 1000).toFixed(1).padStart(5);
    options.narrate?.(`${at}s  ${line}`);
  };
  const events: WorkerEvent[] = [];
  const onWorkerLine = (line: unknown) => {
    if (!isWorkerEvent(line)) return;
    events.push(line);
    const who = line.worker.padEnd(8);
    switch (line.event) {
      case "attempt":
        say(`${who} attempt ${String(line.attempt)}: workflow starts from the top`);
        break;
      case "executing":
        say(`${who} attempt ${String(line.attempt)}: executing ${line.step}`);
        break;
      case "replayed":
        say(
          `${who} attempt ${String(line.attempt)}: ${line.step} returned from the journal, not executed`,
        );
        break;
      case "log":
        if (line.level !== "info") say(`${who} ${line.level}: ${line.message}`);
        break;
      case "started":
      case "stopped":
        break;
    }
  };

  const sql = postgres(options.databaseUrl, { max: 1, onnotice: () => undefined });
  const apiKey = randomBytes(24).toString("hex");
  const processes: JsonProcess[] = [];
  let api: FakeApi | undefined;
  try {
    api = await startFakeApi((call) => {
      say(
        `api       summarization request with key ${call.key}: ${call.applied ? "applied" : "duplicate key, not applied again"}`,
      );
    });
    const apiUrl = api.url;
    const engine = new JsonProcess(ENGINE_ENTRY, {
      DATABASE_URL: options.databaseUrl,
      SPOOL_API_KEY: apiKey,
      SPOOL_PORT: "0",
      SPOOL_LEASE_SECONDS: String(leaseSeconds),
    });
    processes.push(engine);
    const listening = await engine.waitForLine(
      (line): line is EngineLog & { url: string } =>
        isEngineLog(line) && line.msg === "listening" && typeof line.url === "string",
      "the engine to listen",
    );
    const url = listening.url;
    say(`engine    listening on ${url}, lease ${String(leaseSeconds)} s`);

    const workerEnv = (name: string) => ({
      SPOOL_URL: url,
      SPOOL_API_KEY: apiKey,
      DEMO_WORKER: name,
      DEMO_STEP_MS: String(stepMs),
      DEMO_API_URL: apiUrl,
    });
    const victim = new JsonProcess(WORKER_ENTRY, workerEnv("worker-a"), onWorkerLine);
    processes.push(victim);
    await victim.waitForLine(
      isEvent("log", (e) => e.message === "connected to the engine"),
      "worker-a to connect",
    );
    say(`worker-a  connected (pid ${String(victim.pid)})`);

    const runId = await trigger(url, apiKey);
    say(`client    triggered run ${runId}`);

    await victim.waitForLine(
      isEvent("executing", (e) => e.step === "summarize"),
      "worker-a to start the second step",
    );
    // Halfway through the step, so it is truly interrupted, not finished-but-unreported.
    await new Promise((resolve) => setTimeout(resolve, stepMs / 2));
    victim.signal("SIGKILL");
    const killedAt = Date.now();
    await victim.exited;
    const recordedAtKill = await recordedSteps(sql, runId);
    say(
      `demo      kill -9 worker-a in the middle of "summarize"; recorded so far: ${recordedAtKill.join(", ") || "nothing"}`,
    );

    const rescuer = new JsonProcess(WORKER_ENTRY, workerEnv("worker-b"), onWorkerLine);
    processes.push(rescuer);
    say(`worker-b  started (pid ${String(rescuer.pid)}); waiting for worker-a's lease to expire`);
    await rescuer.waitForLine(
      isEvent("attempt"),
      "worker-b to take over the run",
      leaseSeconds * 1000 + 10_000,
    );
    const recoveryMs = Date.now() - killedAt;
    say(`worker-b  took the run over ${(recoveryMs / 1000).toFixed(1)} s after the kill`);

    await waitUntil(
      async () => (await runRow(sql, runId))?.status === "succeeded",
      "the run to succeed",
      stepMs * STEPS.length + 15_000,
    );
    const run = await runRow(sql, runId);
    say(`client    run succeeded with ${JSON.stringify(run?.output)}`);

    rescuer.signal("SIGTERM");
    engine.signal("SIGTERM");
    const [rescuerExit, engineExit] = await Promise.all([rescuer.exited, engine.exited]);

    const journal = await sql<{ seq: number; name: string }[]>`
      SELECT seq, name FROM steps WHERE run_id = ${runId} ORDER BY seq`;
    const executed = (worker: string, step: string) =>
      events.filter((e) => e.event === "executing" && e.worker === worker && e.step === step)
        .length;
    const executedAnywhere = (step: string) =>
      events.filter((e) => e.event === "executing" && e.step === step).length;
    const rescuerAttempt = events.find(isEvent("attempt", (e) => e.worker === "worker-b"));
    const engineErrors = engine.lines.filter((l) => isEngineLog(l) && l.level >= 50);
    const expectedOutput = { topic: "durable agents", summary: "2 sources on durable agents" };

    const summarizeKey = `${runId}:${String(STEPS.indexOf("summarize"))}`;
    const apiCalls = api.calls;
    const checks: Check[] = [
      check(
        "worker-a died in the middle of summarize, after fetch-sources was recorded",
        executed("worker-a", "summarize") === 1 &&
          isDeepStrictEqual(recordedAtKill, ["fetch-sources"]),
        `recorded at the kill: [${recordedAtKill.join(", ")}]`,
      ),
      check(
        "worker-b took the run over as attempt 2",
        rescuerAttempt?.attempt === 2,
        `attempt ${String(rescuerAttempt?.attempt)}`,
      ),
      check(
        "fetch-sources was replayed from the journal, not executed again",
        events.some(
          isEvent("replayed", (e) => e.worker === "worker-b" && e.step === "fetch-sources"),
        ) && executedAnywhere("fetch-sources") === 1,
        `executed ${String(executedAnywhere("fetch-sources"))} time(s) in total`,
      ),
      check(
        "the interrupted step ran again on worker-b (execution is at least once)",
        executed("worker-b", "summarize") === 1,
        `summarize executed ${String(executedAnywhere("summarize"))} time(s) in total`,
      ),
      check(
        "write-report executed exactly once",
        executedAnywhere("write-report") === 1,
        `executed ${String(executedAnywhere("write-report"))} time(s)`,
      ),
      check(
        "the run succeeded with the output of all three steps",
        run?.status === "succeeded" && isDeepStrictEqual(run.output, expectedOutput),
        `${String(run?.status)}: ${JSON.stringify(run?.output)}`,
      ),
      check(
        "the journal holds each step once, in order",
        isDeepStrictEqual(
          journal.map((s) => [s.seq, s.name]),
          STEPS.map((name, seq) => [seq, name]),
        ),
        journal.map((s) => `${String(s.seq)}:${s.name}`).join(", "),
      ),
      check(
        "the paid API was called by both attempts with the same key and applied it once",
        apiCalls.length === 2 &&
          apiCalls.every((c) => c.key === summarizeKey) &&
          apiCalls.filter((c) => c.applied).length === 1,
        `${String(apiCalls.length)} call(s), ${String(apiCalls.filter((c) => c.applied).length)} applied, keys [${[...new Set(apiCalls.map((c) => c.key))].join(", ")}]`,
      ),
      check(
        "the engine logged no errors",
        engineErrors.length === 0,
        `${String(engineErrors.length)} error line(s)`,
      ),
      check(
        "worker-b and the engine shut down cleanly on SIGTERM",
        rescuerExit === 0 && engineExit === 0,
        `exit codes ${String(rescuerExit)} and ${String(engineExit)}`,
      ),
    ];
    return { runId, checks, recoveryMs, events };
  } finally {
    // Only the processes this demo started; anything still running is killed.
    for (const child of processes) child.signal("SIGKILL");
    await Promise.all(processes.map((p) => p.exited));
    await sql.end();
    await api?.close();
  }
}

function check(name: string, passed: boolean, detail: string): Check {
  return { name, passed, detail };
}

async function trigger(url: string, apiKey: string): Promise<string> {
  const response = await fetch(`${url}/spool.v1.RunService/TriggerRun`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      tenantId: "demo",
      workflow: WORKFLOW,
      input: { topic: "durable agents" },
      idempotencyKey: `kill-demo-${randomUUID()}`,
    }),
  });
  if (!response.ok)
    throw new Error(`trigger failed: HTTP ${String(response.status)} ${await response.text()}`);
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("runId" in body) ||
    typeof body.runId !== "string"
  ) {
    throw new Error("trigger returned no run id");
  }
  return body.runId;
}

async function runRow(sql: postgres.Sql, runId: string) {
  const [row] = await sql<{ status: string; output: unknown }[]>`
    SELECT status, output FROM runs WHERE id = ${runId}`;
  return row;
}

async function recordedSteps(sql: postgres.Sql, runId: string): Promise<string[]> {
  const rows = await sql<
    { name: string }[]
  >`SELECT name FROM steps WHERE run_id = ${runId} ORDER BY seq`;
  return rows.map((r) => r.name);
}
