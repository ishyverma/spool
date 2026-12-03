import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { runZombie } from "../src/scenarios/zombie.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("a zombie worker paused past its lease and resumed", () => {
  it("changes nothing when it wakes: no step, no second effect, the run finished once", async () => {
    const result = await runZombie({ databaseUrl: db.url, stepMs: 800, leaseSeconds: 1 });

    expect(result.report.violations).toEqual([]);
    expect(result.report).toMatchObject({ runs: 1, effects: 3 });
    expect(result.zombieStopped).toBe(true);
    expect(result.stepsStartedAfterResume).toBe(0);
    // The zombie had already called the ledger for its step before it froze; the rescuer
    // ran the step again with the same key, and the ledger applied it once.
    expect(result.callsForPausedStep).toBe(2);
    expect(result.engineErrors).toBe(0);
  });
});
