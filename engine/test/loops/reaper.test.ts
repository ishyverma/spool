import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startReaper } from "../../src/loops/reaper.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { Queryable } from "../../src/store/transaction.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const silent = pino({ level: "silent" });

/** Leased tasks on a queue of their own; negative seconds means the lease already expired. */
async function seedLeased(
  sql: Queryable,
  queue: string,
  count: number,
  secondsLeft: number,
): Promise<void> {
  await sql`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow, attempt, lease_owner, lease_expires_at)
    SELECT gen_random_uuid(), ${queue}, 't', 'w', 1, 'crashed-worker',
           now() + make_interval(secs => ${secondsLeft})
    FROM generate_series(1, ${count})`;
}

async function leaseState(sql: Queryable, queue: string) {
  const [row] = await sql<{ leased: number; released: number; maxExpiries: number }[]>`
    SELECT count(*) FILTER (WHERE lease_owner IS NOT NULL)::int AS leased,
           count(*) FILTER (WHERE lease_owner IS NULL)::int AS released,
           coalesce(max(lease_expiries), 0)::int AS "maxExpiries"
    FROM tasks WHERE queue = ${queue}`;
  return row ?? { leased: 0, released: 0, maxExpiries: 0 };
}

async function expiredCount(metrics: EngineMetrics): Promise<number> {
  const metric = await metrics.leaseExpired.get();
  return metric.values[0]?.value ?? 0;
}

describe("reaper", () => {
  it("returns expired leases to the queue on its interval, leaves live ones, and counts them", async () => {
    const queue = `q-${randomUUID()}`;
    await seedLeased(db.sql, queue, 5, -1);
    await seedLeased(db.sql, queue, 2, 60);
    const metrics = createMetrics();
    const reaper = startReaper({ sql: db.sql, intervalMs: 10, metrics, logger: silent });

    try {
      await waitFor(
        async () => (await leaseState(db.sql, queue)).released === 5,
        "the expired leases to be released",
      );
    } finally {
      await reaper.stop();
    }

    expect(await leaseState(db.sql, queue)).toEqual({ leased: 2, released: 5, maxExpiries: 1 });
    expect(await expiredCount(metrics)).toBe(5);
  });

  it("releases a backlog larger than one batch in a single sweep", async () => {
    const queue = `q-${randomUUID()}`;
    await seedLeased(db.sql, queue, 35, -1);
    const reaper = startReaper({
      sql: db.sql,
      intervalMs: 3_600_000,
      batchSize: 10,
      metrics: createMetrics(),
      logger: silent,
    });

    try {
      expect(await reaper.sweep()).toBeGreaterThanOrEqual(35);
    } finally {
      await reaper.stop();
    }
    expect((await leaseState(db.sql, queue)).leased).toBe(0);
  });

  it("releases each task exactly once when several engines reap at the same time", async () => {
    const queue = `q-${randomUUID()}`;
    await seedLeased(db.sql, queue, 400, -1);
    const metrics = Array.from({ length: 4 }, () => createMetrics());
    const reapers = metrics.map((m) =>
      startReaper({ sql: db.sql, intervalMs: 1, batchSize: 25, metrics: m, logger: silent }),
    );

    try {
      await waitFor(
        async () => (await leaseState(db.sql, queue)).released === 400,
        "every expired lease to be released",
      );
    } finally {
      await Promise.all(reapers.map((reaper) => reaper.stop()));
    }

    expect((await leaseState(db.sql, queue)).maxExpiries).toBe(1);
    const counted = await Promise.all(metrics.map(expiredCount));
    // Other tests share the database, so these reapers may also count their tasks.
    expect(counted.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(400);
  });

  it("logs a failed sweep and keeps going", async () => {
    const broken = await createTestDatabase();
    const warnings: string[] = [];
    const reaper = startReaper({
      sql: broken.sql,
      intervalMs: 10,
      metrics: createMetrics(),
      logger: pino({ level: "warn" }, { write: (line: string) => warnings.push(line) }),
    });

    try {
      await broken.sql`ALTER TABLE tasks RENAME TO tasks_gone`;
      await waitFor(() => warnings.length >= 2, "two failed sweeps to be logged");
      expect(warnings[0]).toContain("lease reaper sweep failed");

      await broken.sql`ALTER TABLE tasks_gone RENAME TO tasks`;
      await seedLeased(broken.sql, "q", 3, -1);
      await waitFor(
        async () => (await leaseState(broken.sql, "q")).released === 3,
        "the reaper to recover",
      );
    } finally {
      await reaper.stop();
      await broken.drop();
    }
  });

  it("stops promptly even when the next sweep is an hour away", async () => {
    const reaper = startReaper({
      sql: db.sql,
      intervalMs: 3_600_000,
      metrics: createMetrics(),
      logger: silent,
    });
    const started = performance.now();

    await reaper.stop();

    expect(performance.now() - started).toBeLessThan(500);
  });
});
