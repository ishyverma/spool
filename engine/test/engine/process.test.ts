import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code } from "@connectrpc/connect";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { connectErrorOf } from "../support/errors.js";
import { spawnEngine } from "../support/engine-process.js";
import { runClient, TEST_API_KEY, workerClient } from "../support/server.js";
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

  it("gives a crashed worker's run to another worker within the lease plus one second", async () => {
    const engine = spawnEngine({
      ...env(),
      SPOOL_LEASE_SECONDS: "1",
      SPOOL_REAPER_INTERVAL_MS: "100",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const worker = workerClient(url);
    const claim = (workerId: string) =>
      worker.claimTasks({ workerId, workflows: ["w"], maxTasks: 1, queue });

    try {
      const { runId } = await runClient(url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input,
      });
      const [crashed] = (await claim("crashed-worker")).tasks;
      const claimedAt = performance.now();
      // The first worker dies here: it never completes and never heartbeats.
      let replacement: Awaited<ReturnType<typeof claim>>["tasks"][number] | undefined;
      await waitFor(async () => {
        [replacement] = (await claim("replacement-worker")).tasks;
        return replacement !== undefined;
      }, "another worker to receive the run");
      const recoveredAfterMs = performance.now() - claimedAt;

      expect(crashed?.runId).toBe(runId);
      expect(replacement).toMatchObject({ runId, attempt: 2 });
      expect(recoveredAfterMs).toBeLessThan(2000);
      const late = await connectErrorOf(
        worker.completeTask({
          taskId: crashed?.taskId ?? 0n,
          workerId: "crashed-worker",
          attempt: 1,
          output: input,
        }),
      );
      expect(late.code).toBe(Code.FailedPrecondition);
      await worker.completeTask({
        taskId: replacement?.taskId ?? 0n,
        workerId: "replacement-worker",
        attempt: 2,
        output: input,
      });
      const [run] = await db.sql`SELECT status FROM runs WHERE id = ${runId}`;
      expect(run).toEqual({ status: "succeeded" });
    } finally {
      engine.child.kill("SIGTERM");
    }
    // A clean exit also proves the reaper's timer was cleared on shutdown.
    expect(await engine.exited).toBe(0);
  });
});
