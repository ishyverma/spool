import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWaker } from "../../src/loops/waker.js";
import { createMetrics } from "../../src/observability/metrics.js";
import { startBackendKiller, victimPool } from "../support/chaos.js";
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

describe("waker under connection loss", () => {
  it("wakes every run once while its connections are killed, logging warnings only", async () => {
    const queue = `q-${randomUUID()}`;
    const pool = victimPool(db.url, 4);
    const levels: number[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write: (line: string) => {
          const parsed: unknown = JSON.parse(line);
          const level =
            typeof parsed === "object" && parsed !== null && "level" in parsed
              ? parsed.level
              : undefined;
          levels.push(typeof level === "number" ? level : Number.NaN);
        },
      },
    );
    const waker = startWaker({
      sql: pool,
      intervalMs: 1,
      batchSize: 5,
      metrics: createMetrics(),
      logger,
    });
    const killer = startBackendKiller(db.url, 5);
    try {
      // Sleepers come due in waves while the waker works.
      for (let wave = 0; wave < 20; wave++) await seedSleepers(db.sql, queue, 20, -1);
      await waitFor(
        async () => (await sleeperState(db.sql, queue)).waiting === 0,
        "every sleeper to wake",
        30_000,
      );
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await waker.stop();
      await pool.end();
    }
    // A wake is one statement: a killed one woke nothing, a committed one woke its batch fully.
    expect(await sleeperState(db.sql, queue)).toEqual({
      waiting: 0,
      tasks: 400,
      distinctRuns: 400,
    });
    expect(await queuedRuns(db.sql, queue)).toBe(400);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.every((level) => level === 40)).toBe(true);
  });
});
