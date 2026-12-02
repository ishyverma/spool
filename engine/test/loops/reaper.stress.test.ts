import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startReaper } from "../../src/loops/reaper.js";
import { createMetrics } from "../../src/observability/metrics.js";
import { startBackendKiller, victimPool } from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("reaper under connection loss", () => {
  it("keeps releasing expired leases, each exactly once, while connections are killed", async () => {
    const queue = `q-${randomUUID()}`;
    const pool = victimPool(db.url, 4);
    const levels: number[] = [];
    const reaper = startReaper({
      sql: pool,
      intervalMs: 1,
      batchSize: 5,
      metrics: createMetrics(),
      logger: pino(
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
      ),
    });
    const killer = startBackendKiller(db.url, 5);
    const leased = async () => {
      const [row] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM tasks
        WHERE queue = ${queue} AND lease_owner IS NOT NULL`;
      return row?.count ?? -1;
    };

    try {
      // Expired leases keep arriving while the reaper works, as crashed workers would leave them.
      for (let wave = 0; wave < 20; wave++) {
        await db.sql`
          INSERT INTO tasks (run_id, queue, tenant_id, workflow, attempt, lease_owner, lease_expires_at)
          SELECT gen_random_uuid(), ${queue}, 't', 'w', 1, 'crashed', now() - interval '1 second'
          FROM generate_series(1, 20)`;
      }
      await waitFor(
        async () => (await leased()) === 0,
        "every expired lease to be released",
        30_000,
      );
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await reaper.stop();
      await pool.end();
    }

    const [row] = await db.sql<{ total: number; once: number }[]>`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE lease_expiries = 1)::int AS once
      FROM tasks WHERE queue = ${queue}`;
    expect(row).toEqual({ total: 400, once: 400 });
    expect(levels.length).toBeGreaterThan(0);
    // Lost connections are warnings, never errors.
    expect(levels.every((level) => level === 40)).toBe(true);
  });
});
