import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { runEngineKill } from "../src/scenarios/engine-kill.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("kill -9 an engine replica behind a load balancer (CI length)", () => {
  it("has the other engines take over its runs within the lease plus 1 s, losing nothing", async () => {
    const result = await runEngineKill({
      databaseUrl: db.url,
      engines: 3,
      workers: 3,
      concurrency: 4,
      steps: 6,
      stepMs: [50, 150],
      sleepMs: 100,
      killEveryMs: 2_000,
      minKills: 4,
      leaseSeconds: 1,
      minTakeovers: 1,
      timeoutMs: 100_000,
    });

    expect(result.report.violations).toEqual([]);
    expect(result.kills).toBeGreaterThanOrEqual(4);
    // The kills landed on work in progress, and every one recovered within the bound.
    expect(result.heldAtKills).toBeGreaterThan(0);
    // At least one run lost its lease with its engine and was taken over through another.
    expect(result.takeovers).toBeGreaterThanOrEqual(1);
    expect(Math.max(...result.recoveryMs)).toBeLessThanOrEqual(result.boundMs);
    expect(result.sleeps).toBeGreaterThan(0);
    expect(result.engineErrors).toBe(0);
    expect(result.cleanExits).toBe(true);
  }, 120_000);
});
