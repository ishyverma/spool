import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWaker } from "../../src/loops/waker.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { queuedRuns, seedSleepers, sleeperState } from "../support/sleepers.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const silent = pino({ level: "silent" });

async function wokenCount(metrics: EngineMetrics): Promise<number> {
  return (await metrics.runsWoken.get()).values[0]?.value ?? 0;
}

describe("waker", () => {
  it("queues due sleepers on its interval, leaves the others asleep, and counts them", async () => {
    const queue = `q-${randomUUID()}`;
    await seedSleepers(db.sql, queue, 5, -1);
    await seedSleepers(db.sql, queue, 3, 3600);
    const metrics = createMetrics();
    const waker = startWaker({ sql: db.sql, intervalMs: 10, metrics, logger: silent });
    try {
      await waitFor(
        async () => (await sleeperState(db.sql, queue)).tasks === 5,
        "five runs to wake",
      );
    } finally {
      await waker.stop();
    }
    expect(await sleeperState(db.sql, queue)).toEqual({ waiting: 3, tasks: 5, distinctRuns: 5 });
    expect(await queuedRuns(db.sql, queue)).toBe(5);
    expect(await wokenCount(metrics)).toBe(5);
  });

  it("works through a backlog bigger than one batch in a single sweep", async () => {
    const queue = `q-${randomUUID()}`;
    await seedSleepers(db.sql, queue, 25, -1);
    const waker = startWaker({
      sql: db.sql,
      intervalMs: 60_000,
      batchSize: 10,
      metrics: createMetrics(),
      logger: silent,
    });
    try {
      expect(await waker.sweep()).toBeGreaterThanOrEqual(25);
    } finally {
      await waker.stop();
    }
    expect(await sleeperState(db.sql, queue)).toEqual({ waiting: 0, tasks: 25, distinctRuns: 25 });
  });

  it("announces woken runs as claimable work, and stays quiet when none were due", async () => {
    const queue = `q-${randomUUID()}`;
    let announced = 0;
    const waker = startWaker({
      sql: db.sql,
      intervalMs: 3_600_000,
      metrics: createMetrics(),
      logger: silent,
      onClaimable: () => {
        announced += 1;
      },
    });
    try {
      await waker.sweep();
      announced = 0;
      expect(await waker.sweep()).toBe(0);
      expect(announced).toBe(0);
      await seedSleepers(db.sql, queue, 4, -1);
      expect(await waker.sweep()).toBe(4);
      expect(announced).toBe(1);
    } finally {
      await waker.stop();
    }
  });

  it("stops promptly, without waiting for its next tick", async () => {
    const waker = startWaker({
      sql: db.sql,
      intervalMs: 60_000,
      metrics: createMetrics(),
      logger: silent,
    });
    const started = performance.now();
    await waker.stop();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("wakes each run exactly once with four wakers racing", async () => {
    const queue = `q-${randomUUID()}`;
    await seedSleepers(db.sql, queue, 400, -1);
    const metrics = createMetrics();
    const wakers = Array.from({ length: 4 }, () =>
      startWaker({ sql: db.sql, intervalMs: 1, batchSize: 7, metrics, logger: silent }),
    );
    try {
      await waitFor(
        async () => (await sleeperState(db.sql, queue)).waiting === 0,
        "every sleeper to wake",
        30_000,
      );
    } finally {
      await Promise.all(wakers.map((w) => w.stop()));
    }
    // One task per run (a second would also break tasks.run_id's unique constraint).
    expect(await sleeperState(db.sql, queue)).toEqual({
      waiting: 0,
      tasks: 400,
      distinctRuns: 400,
    });
    expect(await queuedRuns(db.sql, queue)).toBe(400);
    expect(await wokenCount(metrics)).toBe(400);
  });
});
