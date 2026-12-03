import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TASKS_CHANNEL } from "../../src/loops/listener.js";
import { releaseExpiredLeases } from "../../src/store/tasks.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, transport } from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;
const open: StreamWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.disconnect()));
});

afterAll(async () => {
  await db.drop();
});

/** Collects the notifications on the tasks channel while `act` runs and shortly after. */
async function notificationsDuring(act: () => Promise<unknown>): Promise<string[]> {
  const listener = postgres(db.url, { max: 1 });
  const received: string[] = [];
  const subscription = await listener.listen(TASKS_CHANNEL, (payload) => received.push(payload));
  try {
    await act();
    // A probe notification on the same channel marks the end: everything sent before it
    // has arrived once it has.
    const probe = `probe-${randomUUID()}`;
    await db.sql`SELECT pg_notify(${TASKS_CHANNEL}, ${probe})`;
    await waitFor(() => received.includes(probe), "the probe notification");
    return received.filter((payload) => payload !== probe);
  } finally {
    await subscription.unlisten();
    await listener.end();
  }
}

async function seed(queue: string, rows: number, lease: "free" | "held" | "later") {
  await db.sql`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow, attempt, lease_owner, lease_expires_at, run_after)
    SELECT gen_random_uuid(), ${queue}, 't', 'w', 1,
           CASE WHEN ${lease} = 'held' THEN 'someone' END,
           CASE WHEN ${lease} = 'held' THEN now() - interval '1 second' END,
           CASE WHEN ${lease} = 'later' THEN now() + interval '1 hour' ELSE now() END
    FROM generate_series(1, ${rows})`;
}

describe("the tasks notifications", () => {
  it("name the queue once per statement when tasks become claimable", async () => {
    const queue = `q-${randomUUID()}`;
    expect(await notificationsDuring(() => seed(queue, 50, "free"))).toEqual([queue]);
  });

  it("stay quiet for tasks that are leased or not yet due", async () => {
    const queue = `q-${randomUUID()}`;
    expect(await notificationsDuring(() => seed(queue, 3, "held"))).toEqual([]);
    expect(await notificationsDuring(() => seed(`${queue}-later`, 3, "later"))).toEqual([]);
  });

  it("fire when expired leases go back to the queue", async () => {
    const queue = `q-${randomUUID()}`;
    await seed(queue, 3, "held");
    const received = await notificationsDuring(() => releaseExpiredLeases(db.sql, 1000));
    expect(received).toContain(queue);
  });
});

describe("LISTEN wake-ups", () => {
  let server: RunningServer;

  afterEach(async () => {
    await server.close();
  });

  async function idleWorker(queue: string): Promise<StreamWorker> {
    const worker = new StreamWorker(transport(server.url), {
      workerId: `w-${randomUUID()}`,
      queue,
      pull: 1,
      workflows: ["w"],
    });
    open.push(worker);
    await worker.next("ready");
    // Let the stream make its first, empty claim and settle into waiting. Too short a pause
    // could only let a test pass for the wrong reason (the first claim finding the task),
    // never fail it; with LISTEN turned off these tests fail, so they do test the wake-up.
    await new Promise((resolve) => setTimeout(resolve, 200));
    return worker;
  }

  async function triggerOn(queue: string): Promise<number> {
    const started = performance.now();
    await runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", queue, input: json(1) });
    return started;
  }

  it("hand an idle stream new work at once, not at its next poll", async () => {
    // A minute between polls: only a notification can explain a fast delivery.
    server = await startTestServer(db, { pollIntervalMs: 60_000 });
    const queue = `q-${randomUUID()}`;
    const worker = await idleWorker(queue);

    const started = await triggerOn(queue);
    await worker.next("task", () => true, 5000);

    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("keep working after the listening connection is killed and reconnects", async () => {
    server = await startTestServer(db, { pollIntervalMs: 60_000 });
    const queue = `q-${randomUUID()}`;
    const worker = await idleWorker(queue);

    const [killed] = await db.sql<{ killed: boolean }[]>`
      SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
      WHERE application_name = 'spool-listen' AND datname = current_database()`;
    expect(killed?.killed).toBe(true);
    await waitFor(
      async () =>
        (
          await db.sql`SELECT 1 FROM pg_stat_activity
                       WHERE application_name = 'spool-listen' AND datname = current_database()`
        ).length === 1,
      "the listener to reconnect",
    );

    await triggerOn(queue);
    await worker.next("task", () => true, 5000);
  });
});
