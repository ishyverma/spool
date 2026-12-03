import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { runWorkerKill } from "../src/scenarios/worker-kill.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("kill -9 a random worker every 400 ms (CI length)", () => {
  it("loses no step and duplicates no effect: every run finishes once, every effect is in the ledger once", async () => {
    const result = await runWorkerKill({
      databaseUrl: db.url,
      workers: 3,
      concurrency: 4,
      runs: 40,
      steps: 4,
      killEveryMs: 400,
      leaseSeconds: 1,
    });

    expect(result.report.violations).toEqual([]);
    expect(result.report).toMatchObject({ runs: 40, effects: 40 * 4 });
    // The faults really hit work in progress: workers died mid-step, so steps ran again
    // (absorbed by the ledger) and runs were replayed from their journals.
    expect(result.kills).toBeGreaterThanOrEqual(5);
    expect(result.duplicateCalls).toBeGreaterThan(0);
    expect(result.replayedSteps).toBeGreaterThan(0);
    expect(result.engineErrors).toBe(0);
    expect(result.cleanExits).toBe(true);
  });
});
