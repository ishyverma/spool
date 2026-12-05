import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { runDuplicateTrigger } from "../src/scenarios/duplicate-trigger.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("100 concurrent triggers with one key across engines, one killed mid-burst", () => {
  it("creates exactly one run per key and answers every trigger with it", async () => {
    const result = await runDuplicateTrigger({
      databaseUrl: db.url,
      engines: 3,
      rounds: 10,
      concurrent: 100,
      killEvery: 2,
    });

    expect(result.violations).toEqual([]);
    expect(result.triggers).toBe(1_000);
    expect(result.killedDuring).toBe(5);
    // Kills landed on triggers in flight, which were sent again under the same key.
    expect(result.retried).toBeGreaterThan(0);
    expect(result.engineErrors).toBe(0);
  }, 120_000);
});
