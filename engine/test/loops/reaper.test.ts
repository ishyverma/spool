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
    // Each released task runs again: counted as a retry for its expired lease.
    expect((await metrics.retries.get()).values).toEqual([
      expect.objectContaining({ labels: { reason: "lease_expired" }, value: 5 }),
    ]);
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

  describe("with a lease-expiry cap", () => {
    /** A run whose task's lease has already expired `expiries` times in a row and again now. */
    async function runExpiredTimes(queue: string, expiries: number): Promise<string> {
      const [run] = await db.sql<{ id: string }[]>`
        INSERT INTO runs (id, tenant_id, workflow, status, input)
        VALUES (uuidv7(), 't', 'w', 'running', '{}') RETURNING id`;
      if (run === undefined) throw new Error("no run");
      await db.sql`
        INSERT INTO tasks (run_id, queue, tenant_id, workflow, attempt, lease_expiries,
                           lease_owner, lease_expires_at)
        VALUES (${run.id}, ${queue}, 't', 'w', ${expiries + 1}, ${expiries},
                'crashed-worker', now() - interval '1 second')`;
      return run.id;
    }

    async function runState(runId: string) {
      const [row] = await db.sql<{ status: string; error: unknown; hasTask: boolean }[]>`
        SELECT status, error, EXISTS (SELECT 1 FROM tasks WHERE run_id = runs.id) AS "hasTask"
        FROM runs WHERE id = ${runId}`;
      return row;
    }

    it("fails a run whose lease expired the maximum number of times in a row", async () => {
      const queue = `q-${randomUUID()}`;
      const doomed = await runExpiredTimes(queue, 2);
      const spared = await runExpiredTimes(queue, 1);
      const metrics = createMetrics();
      const reaper = startReaper({
        sql: db.sql,
        intervalMs: 3_600_000,
        maxLeaseExpiries: 3,
        metrics,
        logger: silent,
      });

      try {
        await reaper.sweep();
      } finally {
        await reaper.stop();
      }

      expect(await runState(doomed)).toEqual({
        status: "failed",
        hasTask: false,
        error: {
          reason: "lease_expired",
          leaseExpiries: 3,
          message:
            "the lease expired 3 times in a row without a step being recorded: the workers running it keep dying or stalling",
        },
      });
      expect(await runState(spared)).toMatchObject({ status: "running", hasTask: true });
      const [task] = await db.sql<{ owner: string | null; expiries: number }[]>`
        SELECT lease_owner AS owner, lease_expiries AS expiries FROM tasks WHERE run_id = ${spared}`;
      expect(task).toEqual({ owner: null, expiries: 2 });
      const failed = await metrics.runsFailed.get();
      expect(failed.values).toEqual([
        expect.objectContaining({ value: 1, labels: { reason: "lease_expired" } }),
      ]);
    });

    it("fails each exhausted run exactly once when several engines reap at the same time", async () => {
      const queue = `q-${randomUUID()}`;
      const runIds = await Promise.all(
        Array.from({ length: 100 }, (_, i) => runExpiredTimes(queue, i % 2 === 0 ? 4 : 0)),
      );
      const metrics = Array.from({ length: 4 }, () => createMetrics());
      const reapers = metrics.map((m) =>
        startReaper({
          sql: db.sql,
          intervalMs: 1,
          batchSize: 7,
          maxLeaseExpiries: 5,
          metrics: m,
          logger: silent,
        }),
      );

      try {
        await waitFor(async () => {
          const [row] = await db.sql<{ pending: number }[]>`
            SELECT count(*)::int AS pending FROM tasks
            WHERE queue = ${queue} AND lease_owner IS NOT NULL`;
          return row?.pending === 0;
        }, "every expired lease to be handled");
      } finally {
        await Promise.all(reapers.map((reaper) => reaper.stop()));
      }

      const states = await Promise.all(runIds.map(runState));
      expect(states.filter((s) => s?.status === "failed")).toHaveLength(50);
      expect(states.filter((s) => s?.status === "running" && s.hasTask)).toHaveLength(50);
      const failedCounts = await Promise.all(
        metrics.map(async (m) =>
          (await m.runsFailed.get()).values.reduce((n, v) => n + v.value, 0),
        ),
      );
      // Other tests share the database, so the total may include their runs.
      expect(failedCounts.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(50);
    });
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

  it("announces released leases as claimable work, and stays quiet when none expired", async () => {
    const queue = `q-${randomUUID()}`;
    let announced = 0;
    const reaper = startReaper({
      sql: db.sql,
      intervalMs: 3_600_000,
      metrics: createMetrics(),
      logger: silent,
      onClaimable: () => {
        announced += 1;
      },
    });
    try {
      // Other tests' leases may expire in this shared database: first sweep those away.
      await reaper.sweep();
      announced = 0;
      expect(await reaper.sweep()).toBe(0);
      expect(announced).toBe(0);
      await seedLeased(db.sql, queue, 3, -1);
      expect(await reaper.sweep()).toBe(3);
      expect(announced).toBe(1);
    } finally {
      await reaper.stop();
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
