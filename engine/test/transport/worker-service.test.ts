import { randomUUID } from "node:crypto";
import http2 from "node:http2";
import { create, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import { ConnectRequestSchema } from "@spool/proto/spool/v1/workers_pb";
import { pino } from "pino";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import { releaseExpiredLeases } from "../../src/store/tasks.js";
import { wakeDueWaits } from "../../src/store/waits.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import {
  grpcTransport,
  runClient,
  startTestServer,
  TEST_API_KEY,
  transport,
} from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;
let server: RunningServer;
let metrics: EngineMetrics;
const LEASE_MS = 30_000;
const open: StreamWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  metrics = createMetrics();
  server = await startTestServer(db, { metrics, leaseMs: LEASE_MS });
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.disconnect()));
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

function connect(hello: { workerId?: string; queue: string; pull?: number; workflows?: string[] }) {
  const worker = new StreamWorker(transport(server.url), {
    workerId: hello.workerId ?? "worker-1",
    queue: hello.queue,
    pull: hello.pull ?? 0,
    workflows: hello.workflows ?? ["research-agent"],
  });
  open.push(worker);
  return worker;
}

async function trigger(queue: string, input: JsonValue): Promise<string> {
  const { runId } = await runClient(server.url).triggerRun({
    tenantId: "t",
    workflow: "research-agent",
    queue,
    input: json(input),
  });
  return runId;
}

async function leasedCount(queue: string): Promise<number> {
  const [row] = await db.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM tasks WHERE queue = ${queue} AND lease_owner IS NOT NULL`;
  return row?.count ?? -1;
}

async function expireAndReap(runId: string): Promise<void> {
  await db.sql`
    UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
  await releaseExpiredLeases(db.sql, 1000);
}

describe("worker stream", () => {
  it("starts with Ready, carrying the lease and how often to heartbeat", async () => {
    const worker = connect({ queue: `q-${randomUUID()}` });

    const ready = await worker.next("ready");

    expect(ready).toMatchObject({ leaseMs: LEASE_MS, heartbeatIntervalMs: LEASE_MS / 3 });
    expect(worker.responses[0]?.kind.case).toBe("ready");
  });

  it("asks for heartbeats well inside the idle timeout, however long the lease", async () => {
    const longLeases = await startTestServer(db, { leaseMs: 3_600_000, idleTimeoutMs: 60_000 });
    const worker = new StreamWorker(transport(longLeases.url), {
      workerId: "worker-1",
      queue: `q-${randomUUID()}`,
      pull: 0,
    });
    try {
      const ready = await worker.next("ready");
      expect(ready).toMatchObject({ leaseMs: 3_600_000, heartbeatIntervalMs: 20_000 });
    } finally {
      await worker.disconnect();
      await longLeases.close();
    }
  });

  it("runs a workflow end to end: task with input, step reports, completion", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, { topic: "streams" });
    const worker = connect({ queue, pull: 1 });

    const task = await worker.next("task");
    const input = task.input === undefined ? undefined : toJson(ValueSchema, task.input);
    const lease = { taskId: task.taskId, attempt: task.attempt };
    const first = await worker.report({ ...lease, seq: 0, name: "plan", output: { q: 2 } });
    const again = await worker.report({ ...lease, seq: 0, name: "plan", output: { q: 2 } });
    const second = await worker.report({ ...lease, seq: 1, name: "write", output: "notes" });
    const done = await worker.complete({ ...lease, output: { summary: "done" } });

    expect(task).toMatchObject({ runId, attempt: 1, workflow: "research-agent", journal: [] });
    expect(input).toEqual({ topic: "streams" });
    expect(first).toMatchObject({ case: "ack", value: { recorded: true } });
    expect(again).toMatchObject({ case: "ack", value: { recorded: false } });
    expect(second).toMatchObject({ case: "ack", value: { recorded: true } });
    expect(done).toMatchObject({ case: "ack" });
    const [run] = await db.sql`SELECT status, output FROM runs WHERE id = ${runId}`;
    expect(run).toEqual({ status: "succeeded", output: { summary: "done" } });
    const steps = await db.sql`SELECT seq, name FROM steps WHERE run_id = ${runId} ORDER BY seq`;
    expect(steps).toEqual([
      { seq: 0, name: "plan" },
      { seq: 1, name: "write" },
    ]);
  });

  it("never sends more tasks than the worker pulled", async () => {
    const queue = `q-${randomUUID()}`;
    for (let n = 0; n < 5; n++) await trigger(queue, n);
    const worker = connect({ queue, pull: 2 });

    await worker.next("task");
    await worker.next("task");
    // Absence can only be shown over time: the stream polls every 10 ms, so 30 polls
    // passing without a third task means the limit held, not that we were unlucky.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(worker.tasks()).toHaveLength(2);
    expect(await leasedCount(queue)).toBe(2);

    worker.pull(1);
    await worker.next("task");
    expect(worker.tasks()).toHaveLength(3);
    expect(await leasedCount(queue)).toBe(3);
  });

  it("delivers a task triggered after the worker connected, within a few polls", async () => {
    const queue = `q-${randomUUID()}`;
    const worker = connect({ queue, pull: 1 });
    await worker.next("ready");

    const runId = await trigger(queue, "late");

    expect(await worker.next("task")).toMatchObject({ runId });
  });

  it("answers failures by request id and keeps the stream open", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, 1);
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");
    const lease = { taskId: task.taskId, attempt: task.attempt };
    await worker.report({ ...lease, seq: 0, name: "plan", output: 1 });

    const mismatch = await worker.report({ ...lease, seq: 0, name: "renamed", output: 1 });
    const gap = await worker.report({ ...lease, seq: 5, name: "later", output: 1 });
    const stale = await worker.report({ ...lease, attempt: 9, seq: 1, name: "next", output: 1 });
    const invalid = await worker.report({ ...lease, seq: -1, name: "x", output: 1 });
    const fine = await worker.report({ ...lease, seq: 1, name: "next", output: 1 });

    expect(mismatch).toMatchObject({
      case: "failure",
      value: { code: "STEP_MISMATCH", retryable: false },
    });
    expect(gap).toMatchObject({ case: "failure", value: { code: "INVALID_ARGUMENT" } });
    expect(stale).toMatchObject({ case: "failure", value: { code: "LEASE_LOST" } });
    expect(invalid).toMatchObject({ case: "failure", value: { code: "INVALID_ARGUMENT" } });
    expect(fine).toMatchObject({ case: "ack", value: { recorded: true } });
    expect(worker.isEnded).toBe(false);
  });

  it("counts a stale completion and rejects it, leaving the run alone", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, 1);
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");
    await expireAndReap(runId);
    const before = (await metrics.fencedCompletions.get()).values[0]?.value ?? 0;

    const reply = await worker.complete({ taskId: task.taskId, attempt: task.attempt, output: 1 });

    expect(reply).toMatchObject({ case: "failure", value: { code: "LEASE_LOST" } });
    expect((await metrics.fencedCompletions.get()).values[0]?.value).toBe(before + 1);
    const [run] = await db.sql`SELECT status FROM runs WHERE id = ${runId}`;
    expect(run).toEqual({ status: "queued" });
  });

  it("renews held leases on heartbeat and names the ones it lost", async () => {
    const queue = `q-${randomUUID()}`;
    const kept = await trigger(queue, 1);
    const lost = await trigger(queue, 2);
    const worker = connect({ queue, pull: 2 });
    const tasks = [await worker.next("task"), await worker.next("task")];
    const byRun = (id: string) => tasks.find((t) => t.runId === id);
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() + interval '1 second' WHERE run_id = ${kept}`;
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${lost}`;

    const ack = await worker.heartbeat(
      tasks.map((t) => ({ taskId: t.taskId, attempt: t.attempt })),
    );

    expect(ack.lost.map((l) => l.taskId)).toEqual([byRun(lost)?.taskId]);
    const leases = await db.sql<{ runId: string; secondsLeft: number }[]>`
      SELECT run_id AS "runId", extract(epoch FROM lease_expires_at - now())::float AS "secondsLeft"
      FROM tasks WHERE queue = ${queue}`;
    expect(leases.find((l) => l.runId === kept)?.secondsLeft).toBeGreaterThan(25);
    // A lost lease is never revived: the reaper or another worker may already own it.
    expect(leases.find((l) => l.runId === lost)?.secondsLeft).toBeLessThan(0);
  });

  it("does not renew a lease that another worker holds", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, 1);
    const holder = connect({ workerId: "holder", queue, pull: 1 });
    const task = await holder.next("task");
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() + interval '1 second' WHERE run_id = ${runId}`;
    const intruder = connect({ workerId: "intruder", queue });

    const ack = await intruder.heartbeat([{ taskId: task.taskId, attempt: task.attempt }]);

    expect(ack.lost.map((l) => l.taskId)).toEqual([task.taskId]);
    const [lease] = await db.sql<{ secondsLeft: number }[]>`
      SELECT extract(epoch FROM lease_expires_at - now())::float AS "secondsLeft"
      FROM tasks WHERE run_id = ${runId}`;
    expect(lease?.secondsLeft).toBeLessThan(2);
  });

  it("hands a disconnected worker's run, with its journal, to the next worker", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, 1);
    const crashed = connect({ workerId: "crashed", queue, pull: 1 });
    const first = await crashed.next("task");
    await crashed.report({ taskId: first.taskId, attempt: 1, seq: 0, name: "plan", output: "p" });

    await crashed.disconnect();
    // The lease outlives the stream: a blip must not hand a running step to someone else.
    expect(await leasedCount(queue)).toBe(1);
    await expireAndReap(runId);
    const next = connect({ workerId: "replacement", queue, pull: 1 });
    const second = await next.next("task");

    expect(second).toMatchObject({ runId, attempt: 2 });
    expect(second.journal.map((e) => e.name)).toEqual(["plan"]);
    const done = await next.complete({ taskId: second.taskId, attempt: 2, output: "ok" });
    expect(done.case).toBe("ack");
  });

  it("lets a reconnected worker keep reporting on a lease it still holds", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, 1);
    const before = connect({ workerId: "w-1", queue, pull: 1 });
    const task = await before.next("task");
    await before.disconnect();

    const after = connect({ workerId: "w-1", queue });
    const reply = await after.report({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      output: 1,
    });

    expect(reply).toMatchObject({ case: "ack", value: { recorded: true } });
  });

  it("works for gRPC clients too", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, 1);
    const worker = new StreamWorker(grpcTransport(server.url), {
      workerId: "grpc",
      queue,
      pull: 1,
      workflows: ["research-agent"],
    });
    open.push(worker);

    const task = await worker.next("task");
    const done = await worker.complete({ taskId: task.taskId, attempt: 1, output: 1 });

    expect(task.runId).toBe(runId);
    expect(done.case).toBe("ack");
  });

  it("ends cleanly when the worker half-closes", async () => {
    const worker = connect({ queue: `q-${randomUUID()}` });
    await worker.next("ready");

    worker.finish();

    expect(await worker.ended).toEqual({ error: undefined });
  });
});

describe("worker stream protocol errors", () => {
  it.each([
    ["no hello first", null, { kind: { case: "pull", value: { count: 1 } } }],
    [
      "a second hello",
      { workerId: "w", queue: "q" },
      { kind: { case: "hello", value: { workerId: "w", workflows: ["w"] } } },
    ],
    [
      "pulling past the limit",
      { workerId: "w", queue: "q" },
      { kind: { case: "pull", value: { count: 1_000_000 } } },
    ],
    ["a zero pull", { workerId: "w", queue: "q" }, { kind: { case: "pull", value: { count: 0 } } }],
    [
      "a negative pull",
      { workerId: "w", queue: "q" },
      { kind: { case: "pull", value: { count: -1 } } },
    ],
    ["an empty message", { workerId: "w", queue: "q" }, {}],
  ] satisfies [
    string,
    { workerId: string; queue: string } | null,
    Parameters<StreamWorker["send"]>[0],
  ][])("ends the stream with INVALID_ARGUMENT on %s", async (_, hello, message) => {
    const worker = new StreamWorker(transport(server.url), hello);
    open.push(worker);
    worker.send(message);

    const { error } = await worker.ended;

    expect(error?.code).toBe(Code.InvalidArgument);
  });

  it.each([
    ["an empty worker id", { workerId: "", workflows: ["w"] }],
    ["no workflows", { workerId: "w", workflows: [] }],
    ["a NUL in a workflow", { workerId: "w", workflows: ["w\u0000"] }],
  ])("rejects a hello with %s", async (_, hello) => {
    const worker = new StreamWorker(transport(server.url), hello);
    open.push(worker);

    const { error } = await worker.ended;

    expect(error?.code).toBe(Code.InvalidArgument);
    expect(error?.metadata.get("spool-error-code")).toBe("INVALID_ARGUMENT");
  });

  it.each([
    ["no output", { output: undefined }],
    ["an output over 256 KiB", { output: json("x".repeat(256 * 1024)) }],
    ["a negative duration", { durationMs: -1 }],
    ["an empty step name", { name: "" }],
    ["task id 0", { taskId: 0n }],
    ["attempt 0", { attempt: 0 }],
  ])("answers a step report with %s as INVALID_ARGUMENT", async (_, overrides) => {
    const worker = connect({ queue: `q-${randomUUID()}` });
    worker.send({
      kind: {
        case: "step",
        value: {
          requestId: 7n,
          taskId: 1n,
          attempt: 1,
          seq: 0,
          name: "plan",
          output: json(1),
          durationMs: 0,
          ...overrides,
        },
      },
    });

    expect(await worker.reply(7n)).toMatchObject({
      case: "failure",
      value: { code: "INVALID_ARGUMENT", retryable: false },
    });
  });

  it("requires the API key", async () => {
    const worker = new StreamWorker(transport(server.url, { apiKey: null }), {
      workerId: "w",
      queue: "q",
    });

    const { error } = await worker.ended;

    expect(error?.code).toBe(Code.Unauthenticated);
  });

  describe("a worker that vanishes", () => {
    /** The fields read here of pino's JSON lines, which it always writes. */
    interface LogLine {
      readonly level: number;
      readonly msg: string;
    }

    /** Starts a server whose log lines a test can read. */
    async function loggedServer() {
      const lines: LogLine[] = [];
      const logged = await startTestServer(db, {
        logger: pino(
          { level: "info" },
          { write: (line: string) => lines.push(JSON.parse(line) as LogLine) },
        ),
      });
      // Closing waits for every stream's handler to finish, so its last log line is written.
      let closing: Promise<void> | undefined;
      const close = () => (closing ??= logged.close());
      return { logged, lines, close };
    }

    it("is logged as a disconnect, not an error, when it cancels its stream", async () => {
      const { logged, lines, close } = await loggedServer();
      try {
        const worker = new StreamWorker(transport(logged.url), {
          workerId: "w",
          queue: "q",
          pull: 5,
        });
        await worker.next("ready");

        await worker.disconnect();

        await waitFor(() => lines.some((l) => l.msg === "worker disconnected"), "the disconnect");
        await close();
        expect(lines.filter((l) => l.level >= 50)).toEqual([]);
      } finally {
        await close();
      }
    });

    it("is logged as a disconnect, not an error, when its connection dies (kill -9)", async () => {
      const { logged, lines, close } = await loggedServer();
      try {
        const session = http2.connect(logged.url);
        const stream = session.request({
          ":method": "POST",
          ":path": "/spool.v1.WorkerService/Connect",
          "content-type": "application/connect+proto",
          authorization: `Bearer ${TEST_API_KEY}`,
        });
        const hello = toBinary(
          ConnectRequestSchema,
          create(ConnectRequestSchema, {
            kind: {
              case: "hello",
              value: { workerId: "w", workflows: ["w"], queue: "q", pull: 5 },
            },
          }),
        );
        const envelope = Buffer.alloc(5 + hello.length);
        envelope.writeUInt32BE(hello.length, 1);
        envelope.set(hello, 5);
        stream.write(envelope);
        await new Promise((resolve) => stream.once("data", resolve));

        // No RST_STREAM and no GOAWAY: the socket just closes, as when a process is killed.
        session.socket.destroy();

        await waitFor(() => lines.some((l) => l.msg === "worker disconnected"), "the disconnect");
        await close();
        expect(lines.filter((l) => l.level >= 50)).toEqual([]);
      } finally {
        await close();
      }
    });
  });

  it("answers an unexpected failure with a bare INTERNAL and logs it", async () => {
    const broken = await createTestDatabase();
    const lines: string[] = [];
    const brokenServer = await startTestServer(broken, {
      logger: pino({ level: "error" }, { write: (line: string) => lines.push(line) }),
    });
    try {
      const { runId } = await runClient(brokenServer.url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue: "q",
        input: json(1),
      });
      const worker = new StreamWorker(transport(brokenServer.url), {
        workerId: "w",
        queue: "q",
        pull: 1,
      });
      open.push(worker);
      const task = await worker.next("task");
      await broken.sql`ALTER TABLE steps RENAME TO steps_gone`;

      const reply = await worker.report({
        taskId: task.taskId,
        attempt: 1,
        seq: 0,
        name: "x",
        output: 1,
      });

      expect(reply).toMatchObject({
        case: "failure",
        value: { code: "INTERNAL", message: "internal error" },
      });
      expect(lines.join("\n")).toContain("steps");
      expect(runId).toBeTruthy();
    } finally {
      await Promise.all(open.splice(0).map((w) => w.disconnect()));
      await brokenServer.close();
      await broken.drop();
    }
  });
});

describe("step failures on the stream", () => {
  it("acknowledges a failure and gives the run to the next pull after the backoff", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");

    const reply = await worker.failStep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      error: { type: "RateLimitError", message: "slow down" },
    });
    worker.pull(1);
    const retried = await worker.next("task");

    expect(reply).toMatchObject({ case: "ack", value: { recorded: true } });
    expect(retried).toMatchObject({ runId, attempt: 2, journal: [] });
    const [attempt] = await db.sql<{ error: unknown }[]>`
      SELECT error FROM step_attempts WHERE run_id = ${runId}`;
    expect(attempt?.error).toEqual({ name: "plan", type: "RateLimitError", message: "slow down" });
  });

  it("fails the run on a non-retryable failure", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");

    await worker.failStep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      retryable: false,
    });

    const [run] = await db.sql<{ status: string }[]>`SELECT status FROM runs WHERE id = ${runId}`;
    expect(run?.status).toBe("failed");
    expect(await leasedCount(queue)).toBe(0);
  });

  it.each([
    ["maxAttempts 0", { maxAttempts: 0 }],
    ["maxAttempts 101", { maxAttempts: 101 }],
    ["an empty error type", { error: { type: "", message: "m" } }],
    ["a 4 KiB + 1 message", { error: { type: "E", message: "m".repeat(4097) } }],
    ["a negative seq", { seq: -1 }],
  ])("answers a failure with %s with INVALID_ARGUMENT and keeps the lease", async (_, bad) => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");

    const reply = await worker.failStep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      ...bad,
    });

    expect(reply).toMatchObject({
      case: "failure",
      value: { code: "INVALID_ARGUMENT", retryable: false },
    });
    expect(await leasedCount(queue)).toBe(1);
  });
});

describe("requests on one stream", () => {
  it("are answered as each finishes, so one slow request does not hold up the others", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, { n: 1 });
    await trigger(queue, { n: 2 });
    const worker = connect({ queue, pull: 2 });
    const a = await worker.next("task");
    const b = await worker.next("task");

    // Hold task A's row, as a slow transaction would, so A's report blocks in the engine.
    const blocker = postgres(db.url, { max: 1 });
    const holding = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const held = blocker.begin(async (tx) => {
      await tx`SELECT 1 FROM tasks WHERE id = ${String(a.taskId)}::bigint FOR UPDATE`;
      holding.resolve(undefined);
      await release.promise;
    });
    try {
      await holding.promise;
      const slow = worker.report({
        taskId: a.taskId,
        attempt: a.attempt,
        seq: 0,
        name: "s",
        output: 1,
      });
      const fast = await worker.report({
        taskId: b.taskId,
        attempt: b.attempt,
        seq: 0,
        name: "s",
        output: 2,
      });

      expect(fast.case).toBe("ack");
      release.resolve(undefined);
      expect((await slow).case).toBe("ack");
    } finally {
      release.resolve(undefined);
      await held;
      await blocker.end();
    }
  });
});

describe("model call steps on the stream", () => {
  it.each([
    ["an empty model", { model: "", inputTokens: 1, outputTokens: 1 }],
    ["negative tokens", { model: "m", inputTokens: -1, outputTokens: 1 }],
    ["more than 100,000,000 tokens", { model: "m", inputTokens: 1, outputTokens: 100_000_001 }],
  ])("answers a step with %s with INVALID_ARGUMENT and records nothing", async (_case, llm) => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");
    const requestId = 9999n;

    worker.send({
      kind: {
        case: "step",
        value: {
          requestId,
          taskId: task.taskId,
          attempt: task.attempt,
          seq: 0,
          name: "plan",
          output: json(1),
          durationMs: 5,
          llm,
        },
      },
    });

    expect(await worker.reply(requestId)).toMatchObject({
      case: "failure",
      value: { code: "INVALID_ARGUMENT" },
    });
    expect(await db.sql`SELECT 1 FROM steps WHERE run_id = ${runId}`).toHaveLength(0);
  });
});

describe("sleeps on the stream", () => {
  it("parks the run, then hands it to the next pull with the sleep in its journal once it wakes", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");
    await worker.report({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      output: 1,
    });

    const reply = await worker.sleep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 1,
      durationMs: 3_600_000n,
    });

    expect(reply).toMatchObject({ case: "ack", value: { recorded: true } });
    const [run] = await db.sql<{ status: string }[]>`SELECT status FROM runs WHERE id = ${runId}`;
    expect(run?.status).toBe("sleeping");
    expect(await leasedCount(queue)).toBe(0);

    await db.sql`UPDATE waits SET wake_at = now() WHERE run_id = ${runId}`;
    await wakeDueWaits(db.sql, 1000);
    worker.pull(1);
    const woken = await worker.next("task");
    expect(woken.runId).toBe(runId);
    expect(woken.journal.map((entry) => [entry.seq, entry.name])).toEqual([
      [0, "plan"],
      [1, "(sleep)"],
    ]);
    const done = await worker.complete({ taskId: woken.taskId, attempt: woken.attempt, output: 2 });
    expect(done).toMatchObject({ case: "ack" });
  });

  it("rejects a sleep from a worker that lost its lease", async () => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");

    const reply = await worker.sleep({
      taskId: task.taskId,
      attempt: task.attempt + 1,
      seq: 0,
      durationMs: 1000n,
    });

    expect(reply).toMatchObject({ case: "failure", value: { code: "LEASE_LOST" } });
    expect(await leasedCount(queue)).toBe(1);
  });

  it.each([
    ["a negative duration", { durationMs: -1n }],
    ["a duration over 365 days", { durationMs: 31_536_000_001n }],
    ["a negative seq", { seq: -1 }],
    ["an empty name", { name: "" }],
  ])("answers a sleep with %s with INVALID_ARGUMENT and keeps the lease", async (_, bad) => {
    const queue = `q-${randomUUID()}`;
    await trigger(queue, {});
    const worker = connect({ queue, pull: 1 });
    const task = await worker.next("task");

    const reply = await worker.sleep({
      taskId: task.taskId,
      attempt: task.attempt,
      seq: 0,
      durationMs: 1000n,
      ...bad,
    });

    expect(reply).toMatchObject({
      case: "failure",
      value: { code: "INVALID_ARGUMENT", retryable: false },
    });
    expect(await leasedCount(queue)).toBe(1);
  });
});

describe("engine shutdown", () => {
  it("ends every worker stream cleanly, so workers reconnect elsewhere", async () => {
    const stopping = new AbortController();
    const local = await startTestServer(db, { stopping: stopping.signal });
    const workers = Array.from(
      { length: 3 },
      (_, n) =>
        new StreamWorker(transport(local.url), { workerId: `w-${String(n)}`, queue: "q", pull: 1 }),
    );
    open.push(...workers);
    await Promise.all(workers.map((w) => w.next("ready")));

    stopping.abort();

    const outcomes = await Promise.all(workers.map((w) => w.ended));
    expect(outcomes.every((o) => o.error === undefined)).toBe(true);
    await local.close();
  });

  it("stops claiming once shutdown begins", async () => {
    const queue = `q-${randomUUID()}`;
    const stopping = new AbortController();
    const local = await startTestServer(db, { stopping: stopping.signal });
    const worker = new StreamWorker(transport(local.url), { workerId: "w", queue, pull: 5 });
    open.push(worker);
    await worker.next("ready");

    stopping.abort();
    await worker.ended;
    await runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", queue, input: json(1) });

    // A dispatcher left running would claim within one 10 ms poll; give it twenty.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await leasedCount(queue)).toBe(0);
    expect(worker.tasks()).toEqual([]);
    await local.close();
  });
});
