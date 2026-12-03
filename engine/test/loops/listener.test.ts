import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startTaskListener } from "../../src/loops/listener.js";
import { ANY_QUEUE } from "../../src/services/notifier.js";
import { Wakeups } from "../../src/services/wakeups.js";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, transport } from "../support/server.js";
import { json, StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;
const silent = pino({ level: "silent" });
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

describe("the listener", () => {
  it("wakes one idle stream for a queue's notification, and every idle stream for ANY_QUEUE", async () => {
    const wakeups = new Wakeups();
    const listener = await startTaskListener({ databaseUrl: db.url, wakeups, logger: silent });
    try {
      const signal = new AbortController().signal;
      const one = [wakeups.wait("q", 10_000, signal), wakeups.wait("q", 300, signal)];
      await listener.publish("q");
      expect(await Promise.all(one)).toEqual([true, false]);

      const all = [wakeups.wait("a", 10_000, signal), wakeups.wait("b", 10_000, signal)];
      await listener.publish(ANY_QUEUE);
      expect(await Promise.all(all)).toEqual([true, true]);
    } finally {
      await listener.stop();
    }
  });
});

describe("wake-ups", () => {
  const servers: RunningServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  /** An engine with a minute between polls: quick delivery needs a wake-up. */
  async function engine(): Promise<RunningServer> {
    const server = await startTestServer(db, { pollIntervalMs: 60_000 });
    servers.push(server);
    return server;
  }

  async function idleWorker(server: RunningServer, queue: string): Promise<StreamWorker> {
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
    // never fail it; with the wake-ups removed these tests fail, so they test them.
    await new Promise((resolve) => setTimeout(resolve, 200));
    return worker;
  }

  async function triggerOn(server: RunningServer, queue: string): Promise<number> {
    const started = performance.now();
    await runClient(server.url).triggerRun({ tenantId: "t", workflow: "w", queue, input: json(1) });
    return started;
  }

  it("hand an idle stream on the same engine new work at once", async () => {
    const server = await engine();
    const queue = `q-${randomUUID()}`;
    const worker = await idleWorker(server, queue);

    const started = await triggerOn(server, queue);
    await worker.next("task", () => true, 5000);

    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("reach an idle stream on another engine through NOTIFY", async () => {
    const [a, b] = [await engine(), await engine()];
    const queue = `q-${randomUUID()}`;
    const worker = await idleWorker(b, queue);

    const started = await triggerOn(a, queue);
    await worker.next("task", () => true, 5000);

    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("keep reaching other engines after the listening connections are killed and reconnect", async () => {
    const [a, b] = [await engine(), await engine()];
    const queue = `q-${randomUUID()}`;
    const worker = await idleWorker(b, queue);
    const listeners = async () =>
      (
        await db.sql`SELECT 1 FROM pg_stat_activity
                     WHERE application_name = 'spool-listen' AND datname = current_database()`
      ).length;
    expect(await listeners()).toBe(2);

    await db.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                 WHERE application_name = 'spool-listen' AND datname = current_database()`;
    await waitFor(async () => (await listeners()) === 2, "both listeners to reconnect");

    await triggerOn(a, queue);
    await worker.next("task", () => true, 5000);
  });
});
