import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf } from "../support/errors.js";
import { spawnEngine } from "../support/engine-process.js";
import { runClient, TEST_API_KEY, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const env = () => ({ DATABASE_URL: db.url, SPOOL_API_KEY: TEST_API_KEY, SPOOL_PORT: "0" });
const input = create(ValueSchema, { kind: { case: "numberValue", value: 1 } });

describe("engine process", () => {
  it("exits 1 on invalid config, naming the variable but not its value", async () => {
    const engine = spawnEngine({ DATABASE_URL: db.url, SPOOL_API_KEY: "too-short-secret" });

    expect(await engine.exited).toBe(1);
    expect(engine.stderr()).toContain("SPOOL_API_KEY");
    expect(engine.stderr()).not.toContain("too-short-secret");
  });

  it("serves authenticated requests and exits 0 on SIGTERM with nothing left running", async () => {
    const engine = spawnEngine(env());
    const url = await engine.listening();

    const created = await runClient(url).triggerRun({ tenantId: "t", workflow: "w", input });
    const denied = await connectErrorOf(
      runClient(url, { apiKey: null }).triggerRun({ tenantId: "t", workflow: "w", input }),
    );
    engine.child.kill("SIGTERM");

    expect(created.created).toBe(true);
    expect(denied.code).toBe(Code.Unauthenticated);
    // Exiting on its own proves every timer, socket and pool was closed.
    expect(await engine.exited).toBe(0);
    expect(engine.logs.map((log) => log.msg)).toEqual(
      expect.arrayContaining(["listening", "shutting down", "stopped"]),
    );
  });

  it("never opens more database connections than SPOOL_DB_POOL_SIZE", async () => {
    const engine = spawnEngine({ ...env(), SPOOL_DB_POOL_SIZE: "2" });
    const url = await engine.listening();
    const client = runClient(url);
    let peak = 0;
    const sample = async () => {
      const [row] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'spool-engine'`;
      peak = Math.max(peak, row?.count ?? 0);
    };

    try {
      await Promise.all([
        ...Array.from({ length: 50 }, (_, n) =>
          client.triggerRun({ tenantId: "pool", workflow: "w", idempotencyKey: String(n), input }),
        ),
        ...Array.from({ length: 20 }, sample),
      ]);
      await sample();

      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(2);
    } finally {
      engine.child.kill("SIGTERM");
      await engine.exited;
    }
  });

  it("finishes a request in flight before exiting on SIGTERM", async () => {
    const engine = spawnEngine(env());
    const url = await engine.listening();
    const tenantId = `t-${randomUUID()}`;
    const blocker = postgres(db.url, { max: 1 });
    const release = Promise.withResolvers<undefined>();
    const holdingKey = Promise.withResolvers<undefined>();

    try {
      // Hold the idempotency key so the request blocks inside the engine.
      const holding = blocker.begin(async (tx) => {
        await tx`
          INSERT INTO idempotency_keys (tenant_id, workflow, key, run_id, input_hash)
          VALUES (${tenantId}, 'w', 'k', gen_random_uuid(), '\\x00')`;
        holdingKey.resolve(undefined);
        await release.promise;
        throw new Error("roll back the blocker");
      });
      holding.catch(() => undefined);
      await holdingKey.promise;
      const inFlight = runClient(url).triggerRun({
        tenantId,
        workflow: "w",
        idempotencyKey: "k",
        input,
      });
      await waitFor(async () => {
        const [row] = await db.sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return (row?.waiting ?? 0) > 0;
      }, "the request to block on the held key");

      engine.child.kill("SIGTERM");
      await waitFor(
        () => engine.logs.some((log) => log.msg === "shutting down"),
        "shutdown to begin",
      );
      expect(engine.child.exitCode).toBeNull();

      release.resolve(undefined);
      await expect(inFlight).resolves.toMatchObject({ created: true });
      expect(await engine.exited).toBe(0);
    } finally {
      engine.child.kill("SIGKILL");
      await blocker.end();
    }
  });

  it("exports a run's trace over OTLP/HTTP, flushing what is buffered when it stops", async () => {
    const bodies: { path: string | undefined; type: string | undefined; body: string }[] = [];
    const collector = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        bodies.push({ path: request.url, type: request.headers["content-type"], body });
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const address = collector.address();
    if (address === null || typeof address === "string") throw new Error("no collector port");
    const engine = spawnEngine({
      ...env(),
      SPOOL_OTLP_TRACES_URL: `http://127.0.0.1:${String(address.port)}/v1/traces`,
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const worker = new StreamWorker(transport(url), {
      workerId: "traced-worker",
      queue,
      workflows: ["w"],
      pull: 1,
    });
    let runId: string;
    try {
      ({ runId } = await runClient(url).triggerRun({ tenantId: "t", workflow: "w", queue, input }));
      const task = await worker.next("task");
      await worker.report({ taskId: task.taskId, attempt: 1, seq: 0, name: "plan", output: 1 });
      expect((await worker.complete({ taskId: task.taskId, attempt: 1, output: 1 })).case).toBe(
        "ack",
      );
    } finally {
      await worker.disconnect();
      // Spans are exported in batches every few seconds; stopping must flush them.
      engine.child.kill("SIGTERM");
    }
    expect(await engine.exited).toBe(0);
    collector.close();

    const traceId = runId.replaceAll("-", "");
    const exported = bodies.filter((b) => b.body.includes(traceId));
    expect(exported.length).toBeGreaterThan(0);
    expect(exported[0]).toMatchObject({ path: "/v1/traces", type: "application/json" });
    const text = exported.map((b) => b.body).join("");
    expect(text).toContain('"name":"step plan"');
    expect(text).toContain('"name":"run w"');
    expect(text).toContain("spool-engine");
  });

  it("gives a crashed worker's run to another worker within the lease plus one second", async () => {
    const engine = spawnEngine({
      ...env(),
      SPOOL_LEASE_SECONDS: "1",
      SPOOL_REAPER_INTERVAL_MS: "100",
      SPOOL_POLL_INTERVAL_MS: "20",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const workers: StreamWorker[] = [];
    const connect = (workerId: string) => {
      const worker = new StreamWorker(transport(url), {
        workerId,
        queue,
        workflows: ["w"],
        pull: 1,
      });
      workers.push(worker);
      return worker;
    };

    try {
      const { runId } = await runClient(url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input,
      });
      const crashed = connect("crashed-worker");
      const first = await crashed.next("task");
      await crashed.report({ taskId: first.taskId, attempt: 1, seq: 0, name: "plan", output: 1 });
      // The worker dies: no more heartbeats, no completion, connection gone.
      await crashed.disconnect();
      const diedAt = performance.now();
      const replacement = connect("replacement-worker");
      const second = await replacement.next("task");
      const recoveredAfterMs = performance.now() - diedAt;

      expect(second).toMatchObject({ runId, attempt: 2 });
      expect(second.journal.map((entry) => entry.name)).toEqual(["plan"]);
      expect(recoveredAfterMs).toBeLessThan(2000);
      const done = await replacement.complete({ taskId: second.taskId, attempt: 2, output: 1 });
      expect(done.case).toBe("ack");
      const [run] = await db.sql`SELECT status FROM runs WHERE id = ${runId}`;
      expect(run).toEqual({ status: "succeeded" });
    } finally {
      await Promise.all(workers.map((w) => w.disconnect()));
      engine.child.kill("SIGTERM");
    }
    // A clean exit also proves the reaper's timer was cleared on shutdown.
    expect(await engine.exited).toBe(0);
  });

  it("wakes a sleeping run on its own and hands it to the next worker with its journal", async () => {
    const engine = spawnEngine({
      ...env(),
      SPOOL_WAKER_INTERVAL_MS: "50",
      SPOOL_POLL_INTERVAL_MS: "20",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const worker = new StreamWorker(transport(url), {
      workerId: "sleeper",
      queue,
      workflows: ["w"],
      pull: 1,
    });

    try {
      const { runId } = await runClient(url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input,
      });
      const task = await worker.next("task");
      const slept = await worker.sleep({
        taskId: task.taskId,
        attempt: task.attempt,
        seq: 0,
        durationMs: 300n,
      });
      expect(slept.case).toBe("ack");

      // Nothing outside the engine wakes it: its own waker loop must.
      worker.pull(1);
      const woken = await worker.next("task");
      expect(woken.runId).toBe(runId);
      expect(woken.journal.map((entry) => entry.name)).toEqual(["(sleep)"]);
      const [row] = await db.sql<{ sleptMs: number }[]>`
        SELECT extract(epoch FROM now() - started_at)::float8 * 1000 AS "sleptMs"
        FROM steps WHERE run_id = ${runId} AND seq = 0`;
      expect(row?.sleptMs).toBeGreaterThanOrEqual(300);
    } finally {
      await worker.disconnect();
      engine.child.kill("SIGTERM");
    }
    // A clean exit also proves the waker's timer was cleared on shutdown.
    expect(await engine.exited).toBe(0);
  });

  it("fails a run whose workers keep dying, after SPOOL_MAX_LEASE_EXPIRIES expiries in a row", async () => {
    const engine = spawnEngine({
      ...env(),
      SPOOL_LEASE_SECONDS: "1",
      SPOOL_REAPER_INTERVAL_MS: "100",
      SPOOL_POLL_INTERVAL_MS: "20",
      SPOOL_MAX_LEASE_EXPIRIES: "2",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const workers: StreamWorker[] = [];

    try {
      const { runId } = await runClient(url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input,
      });
      // Each worker takes the run and dies with it, as on a step that crashes the process.
      for (const attempt of [1, 2]) {
        const worker = new StreamWorker(transport(url), {
          workerId: `doomed-${String(attempt)}`,
          queue,
          workflows: ["w"],
          pull: 1,
        });
        workers.push(worker);
        expect(await worker.next("task")).toMatchObject({ runId, attempt });
        await worker.disconnect();
      }

      await waitFor(async () => {
        const [run] = await db.sql<
          { status: string }[]
        >`SELECT status FROM runs WHERE id = ${runId}`;
        return run?.status === "failed";
      }, "the run to fail");
      const [run] = await db.sql<{ error: unknown }[]>`SELECT error FROM runs WHERE id = ${runId}`;
      expect(run?.error).toMatchObject({ reason: "lease_expired", leaseExpiries: 2 });
      const tasks = await db.sql`SELECT 1 FROM tasks WHERE run_id = ${runId}`;
      expect(tasks).toHaveLength(0);
      expect(engine.logs.filter((log) => typeof log.level === "number" && log.level >= 50)).toEqual(
        [],
      );
    } finally {
      await Promise.all(workers.map((w) => w.disconnect()));
      engine.child.kill("SIGTERM");
    }
    expect(await engine.exited).toBe(0);
  });

  it("keeps a step that outlives the lease alive while the worker heartbeats", async () => {
    const engine = spawnEngine({
      ...env(),
      SPOOL_LEASE_SECONDS: "1",
      SPOOL_REAPER_INTERVAL_MS: "50",
      SPOOL_POLL_INTERVAL_MS: "20",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const busy = new StreamWorker(transport(url), {
      workerId: "busy",
      queue,
      workflows: ["w"],
      pull: 1,
    });
    let idle: StreamWorker | undefined;

    try {
      await runClient(url).triggerRun({ tenantId: "t", workflow: "w", queue, input });
      const task = await busy.next("task");
      const ready = await busy.next("ready");
      // Connected only now, so the busy worker certainly holds the run: this worker gets
      // it only if the busy worker's lease is ever lost.
      idle = new StreamWorker(transport(url), {
        workerId: "idle",
        queue,
        workflows: ["w"],
        pull: 1,
      });
      const lease = { taskId: task.taskId, attempt: task.attempt };
      // A 3 s step under a 1 s lease, heartbeating as Ready says to.
      const until = performance.now() + 3000;
      while (performance.now() < until) {
        const ack = await busy.heartbeat([lease]);
        expect(ack.lost).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, ready.heartbeatIntervalMs));
      }

      const done = await busy.complete({ ...lease, output: "finished" });

      expect(done.case).toBe("ack");
      expect(idle.tasks()).toEqual([]);
    } finally {
      await Promise.all([busy.disconnect(), idle?.disconnect()]);
      engine.child.kill("SIGTERM");
      await engine.exited;
    }
  });

  it("ends worker streams and exits 0 on SIGTERM with workers connected", async () => {
    const engine = spawnEngine(env());
    const url = await engine.listening();
    const workers = Array.from(
      { length: 3 },
      (_, n) =>
        new StreamWorker(transport(url), {
          workerId: `w-${String(n)}`,
          queue: `q-${randomUUID()}`,
          workflows: ["w"],
          pull: 1,
        }),
    );
    await Promise.all(workers.map((w) => w.next("ready")));

    engine.child.kill("SIGTERM");

    const outcomes = await Promise.all(workers.map((w) => w.ended));
    expect(outcomes.map((o) => o.error)).toEqual([undefined, undefined, undefined]);
    expect(await engine.exited).toBe(0);
  });
});
