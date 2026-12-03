import { randomUUID } from "node:crypto";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { spawnEngine } from "../support/engine-process.js";
import { runClient, TEST_API_KEY, transport } from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

/** PgBouncer 1.26.1, pinned: prepared statements in transaction mode need 1.21 or later. */
const PGBOUNCER_IMAGE =
  "edoburu/pgbouncer@sha256:8638aa563607256d3c7440437534195f1066a92b68015d89ae9d6b935b444a6d";

let db: TestDatabase;
let pgbouncer: StartedTestContainer;
let pooledUrl: string;

beforeAll(async () => {
  db = await createTestDatabase();
  const direct = new URL(db.url);
  // PgBouncer runs in a container and reaches the test database on the host's mapped port.
  const upstream = new URL(db.url);
  upstream.hostname = "host.docker.internal";
  pgbouncer = await new GenericContainer(PGBOUNCER_IMAGE)
    .withEnvironment({
      DATABASE_URL: upstream.href,
      POOL_MODE: "transaction",
      MAX_PREPARED_STATEMENTS: "200",
      AUTH_TYPE: "scram-sha-256",
      DEFAULT_POOL_SIZE: "5",
    })
    .withExtraHosts([{ host: "host.docker.internal", ipAddress: "host-gateway" }])
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  const pooled = new URL(direct.href);
  pooled.hostname = pgbouncer.getHost();
  pooled.port = String(pgbouncer.getMappedPort(5432));
  pooledUrl = pooled.href;
}, 120_000);

afterAll(async () => {
  await pgbouncer.stop();
  await db.drop();
});

describe("the engine behind PgBouncer in transaction mode", () => {
  it("runs workflows through the pooler, with migrations and LISTEN on the direct connection", async () => {
    const engine = spawnEngine({
      DATABASE_URL: pooledUrl,
      SPOOL_DIRECT_DATABASE_URL: db.url,
      SPOOL_API_KEY: TEST_API_KEY,
      SPOOL_PORT: "0",
      // Ten seconds between polls (the most allowed): delivery within five can only come from
      // a LISTEN wake-up.
      SPOOL_POLL_INTERVAL_MS: "10000",
    });
    const url = await engine.listening();
    const queue = `q-${randomUUID()}`;
    const worker = new StreamWorker(transport(url), {
      workerId: "pooled-worker",
      queue,
      pull: 1,
      workflows: ["w"],
    });
    try {
      await worker.next("ready");
      await new Promise((resolve) => setTimeout(resolve, 200));
      const { runId } = await runClient(url).triggerRun({
        tenantId: "t",
        workflow: "w",
        queue,
        input: json({ via: "pgbouncer" }),
      });
      const task = await worker.next("task", () => true, 5000);
      for (const seq of [0, 1, 2]) {
        const reply = await worker.report({
          taskId: task.taskId,
          attempt: task.attempt,
          seq,
          name: `s${String(seq)}`,
          output: seq,
        });
        expect(reply.case).toBe("ack");
      }
      expect(
        (await worker.complete({ taskId: task.taskId, attempt: task.attempt, output: "done" }))
          .case,
      ).toBe("ack");
      await waitFor(async () => {
        const [run] = await db.sql<
          { status: string }[]
        >`SELECT status FROM runs WHERE id = ${runId}`;
        return run?.status === "succeeded";
      }, "the run to succeed");
      expect(engine.logs.filter((log) => typeof log.level === "number" && log.level >= 50)).toEqual(
        [],
      );
    } finally {
      await worker.disconnect();
      engine.child.kill("SIGTERM");
    }
    expect(await engine.exited).toBe(0);
  });
});
