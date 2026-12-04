import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startQueueDepthMonitor } from "../../src/loops/queue-depth.js";
import { createMetrics } from "../../src/observability/metrics.js";
import { AdmissionControl } from "../../src/services/admission.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const admission = () => new AdmissionControl({ maxQueueDepth: 10, retryAfterSeconds: 1 });

async function seed(count: number, tenant = "t"): Promise<void> {
  await db.sql`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow)
    SELECT gen_random_uuid(), 'default', ${tenant}, 'w' FROM generate_series(1, ${count})`;
}

describe("queue depth monitor", () => {
  it("measures before it returns, then keeps measuring on its interval", async () => {
    await seed(4);
    const control = admission();

    const monitor = await startQueueDepthMonitor({
      sql: db.sql,
      admission: control,
      metrics: createMetrics(),
      intervalMs: 10,
      logger: pino({ level: "silent" }),
    });
    try {
      expect(control.depth).toBe(4);
      await seed(3);
      await waitFor(() => control.depth === 7, "the loop to see the new tasks");
    } finally {
      await monitor.stop();
      await db.sql`DELETE FROM tasks`;
    }
  });

  it("counts by tenant once the queue is full, so admission can shed the tenant holding it", async () => {
    await seed(9, "noisy");
    await seed(1, "small");
    const control = admission();
    const monitor = await startQueueDepthMonitor({
      sql: db.sql,
      admission: control,
      metrics: createMetrics(),
      intervalMs: 3_600_000,
      logger: pino({ level: "silent" }),
    });

    try {
      expect(control.depth).toBe(10);
      expect(() => {
        control.check("noisy");
      }).toThrow(/overloaded|queue/i);
      expect(() => {
        control.check("small");
      }).not.toThrow();
    } finally {
      await monitor.stop();
      await db.sql`DELETE FROM tasks`;
    }
  });

  it("refuses to start when the first measurement fails", async () => {
    const broken = await createTestDatabase();
    await broken.sql`DROP TABLE tasks`;

    try {
      await expect(
        startQueueDepthMonitor({
          sql: broken.sql,
          admission: admission(),
          metrics: createMetrics(),
          intervalMs: 10,
          logger: pino({ level: "silent" }),
        }),
      ).rejects.toThrow(/tasks/);
    } finally {
      await broken.drop();
    }
  });

  it("logs a failed measurement, keeps the last value and keeps trying", async () => {
    const broken = await createTestDatabase();
    const warnings: string[] = [];
    const control = admission();
    const monitor = await startQueueDepthMonitor({
      sql: broken.sql,
      admission: control,
      metrics: createMetrics(),
      intervalMs: 10,
      logger: pino({ level: "warn" }, { write: (line: string) => warnings.push(line) }),
    });

    try {
      await broken.sql`ALTER TABLE tasks RENAME TO tasks_gone`;
      await waitFor(() => warnings.length >= 2, "two failed measurements to be logged");
      expect(control.depth).toBe(0);

      await broken.sql`ALTER TABLE tasks_gone RENAME TO tasks`;
      await broken.sql`
        INSERT INTO tasks (run_id, queue, tenant_id, workflow) VALUES (gen_random_uuid(), 'q', 't', 'w')`;
      await waitFor(() => control.depth === 1, "the loop to recover");
    } finally {
      await monitor.stop();
      await broken.drop();
    }
  });

  it("sets the queue depth gauge per queue, and back to nothing for a queue that emptied", async () => {
    await db.sql`
      INSERT INTO tasks (run_id, queue, tenant_id, workflow)
      SELECT gen_random_uuid(), q, 't', 'w'
      FROM unnest(ARRAY['emails', 'emails', 'agents']) AS q`;
    const metrics = createMetrics();
    const monitor = await startQueueDepthMonitor({
      sql: db.sql,
      admission: admission(),
      metrics,
      intervalMs: 3_600_000,
      logger: pino({ level: "silent" }),
    });
    const depthByQueue = async () =>
      Object.fromEntries(
        (await metrics.queueDepth.get()).values.map((v) => [String(v.labels.queue), v.value]),
      );

    try {
      expect(await depthByQueue()).toEqual({ emails: 2, agents: 1 });
      await db.sql`DELETE FROM tasks WHERE queue = 'agents'`;
      await monitor.refresh();
      expect(await depthByQueue()).toEqual({ emails: 2 });
    } finally {
      await monitor.stop();
      await db.sql`DELETE FROM tasks`;
    }
  });

  it("stops promptly even when the next measurement is an hour away", async () => {
    const monitor = await startQueueDepthMonitor({
      sql: db.sql,
      admission: admission(),
      metrics: createMetrics(),
      intervalMs: 3_600_000,
      logger: pino({ level: "silent" }),
    });
    const started = performance.now();

    await monitor.stop();

    expect(performance.now() - started).toBeLessThan(500);
  });
});
