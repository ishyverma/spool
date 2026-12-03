import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { claimTasks, releaseExpiredLeases } from "../../src/store/tasks.js";
import {
  isConnectionLoss,
  retryOnConnectionLoss,
  startBackendKiller,
  victimPool,
} from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

interface Claim {
  readonly runId: string;
  readonly attempt: number;
  readonly owner: string;
}

async function seed(queue: string, count: number): Promise<void> {
  await db.sql`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow)
    SELECT gen_random_uuid(), ${queue}, 't', 'w' FROM generate_series(1, ${count})`;
}

async function finalAttempts(queue: string): Promise<Map<string, number>> {
  const rows = await db.sql<{ runId: string; attempt: number }[]>`
    SELECT run_id AS "runId", attempt FROM tasks WHERE queue = ${queue}`;
  return new Map(rows.map((row) => [row.runId, row.attempt]));
}

function attemptsByRun(claims: readonly Claim[]): Map<string, number[]> {
  const byRun = new Map<string, number[]>();
  for (const claim of claims)
    byRun.set(claim.runId, [...(byRun.get(claim.runId) ?? []), claim.attempt]);
  return byRun;
}

/**
 * Claimers take tasks with a 1 ms lease while reapers return them as soon as they expire,
 * so every task changes hands many times while claimers and reapers race.
 */
async function churn(queue: string, options: { readonly tolerateConnectionLoss: boolean }) {
  const pool = victimPool(db.url, 24);
  const claims: Claim[] = [];
  let lostCalls = 0;

  async function guarded(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!options.tolerateConnectionLoss || !isConnectionLoss(error)) throw error;
      lostCalls++;
    }
  }

  const claimers = Array.from({ length: 16 }, async (_, n) => {
    const owner = `worker-${String(n)}`;
    for (let round = 0; round < 120; round++) {
      await guarded(async () => {
        const { tasks: batch } = await claimTasks(pool, {
          queue,
          workflows: ["w"],
          owner,
          limit: 5,
          leaseMs: 1,
        });
        claims.push(...batch.map((task) => ({ runId: task.runId, attempt: task.attempt, owner })));
      });
    }
  });
  const reapers = Array.from({ length: 4 }, async () => {
    for (let round = 0; round < 300; round++) {
      await guarded(async () => {
        await releaseExpiredLeases(pool, 50);
      });
    }
  });

  try {
    await Promise.all([...claimers, ...reapers]);
  } finally {
    await pool.end();
  }
  return { claims, lostCalls };
}

describe("claiming under lease churn", () => {
  it("hands out every fencing token exactly once, in order, with no gaps", async () => {
    const queue = `q-${randomUUID()}`;
    await seed(queue, 100);

    const { claims } = await churn(queue, { tolerateConnectionLoss: false });

    const final = await finalAttempts(queue);
    const byRun = attemptsByRun(claims);
    expect(claims.length).toBeGreaterThan(300);
    for (const [runId, attempts] of byRun) {
      const max = final.get(runId) ?? 0;
      expect(attempts.toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: max }, (_, n) => n + 1),
      );
    }
  });

  it("never gives one fencing token to two owners while connections are being killed", async () => {
    const queue = `q-${randomUUID()}`;
    await seed(queue, 100);
    const killer = startBackendKiller(db.url, 5);

    let result: Awaited<ReturnType<typeof churn>>;
    try {
      result = await churn(queue, { tolerateConnectionLoss: true });
    } finally {
      const kills = await killer.stop();
      expect(kills).toBeGreaterThan(0);
    }

    const final = await finalAttempts(queue);
    for (const [runId, attempts] of attemptsByRun(result.claims)) {
      expect(new Set(attempts).size).toBe(attempts.length);
      // A claim whose reply was lost still used its token, so the database may be ahead.
      expect(Math.max(...attempts)).toBeLessThanOrEqual(final.get(runId) ?? 0);
    }
    expect(result.lostCalls).toBeGreaterThan(0);
    const [broken] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM tasks
      WHERE queue = ${queue} AND (lease_owner IS NULL) <> (lease_expires_at IS NULL)`;
    expect(broken?.count).toBe(0);
  });
});

describe("lease timing", () => {
  it("uses the database clock, so a year of engine clock skew changes nothing", async () => {
    const queue = `q-${randomUUID()}`;
    await seed(queue, 1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 365 * 24 * 3600 * 1000);

    try {
      await claimTasks(db.sql, {
        queue,
        workflows: ["w"],
        owner: "skewed",
        limit: 1,
        leaseMs: 30_000,
      });
      await retryOnConnectionLoss(() => releaseExpiredLeases(db.sql, 1000));
    } finally {
      vi.useRealTimers();
    }

    const [row] = await db.sql<{ owner: string; secondsLeft: number }[]>`
      SELECT lease_owner AS owner,
             extract(epoch FROM lease_expires_at - now())::float AS "secondsLeft"
      FROM tasks WHERE queue = ${queue}`;
    expect(row?.owner).toBe("skewed");
    expect(row?.secondsLeft).toBeGreaterThan(25);
    expect(row?.secondsLeft).toBeLessThanOrEqual(30);
  });
});
