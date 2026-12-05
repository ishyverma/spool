import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { PRD_TOXICS, runNetworkFaults } from "../src/scenarios/network-faults.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("500 ms latency and 5% loss between workers and engine (CI length)", () => {
  it("slows the runs down but loses or repeats nothing", async () => {
    const result = await runNetworkFaults({
      databaseUrl: db.url,
      toxics: PRD_TOXICS,
      // Besides the toxics' rare random resets, one every 2 s, each cutting off a request.
      resetEveryMs: 2_000,
      workers: 3,
      concurrency: 4,
      runs: 24,
      steps: 4,
    });

    expect(result.report.violations).toEqual([]);
    expect(result.report.runs).toBe(48);
    expect(result.faulty.stepsPerSecond).toBeLessThan(result.clean.stepsPerSecond / 2);
    // Connections were reset under the workers, and they reconnected and carried on.
    expect(result.resets).toBeGreaterThan(0);
    expect(result.connections).toBeGreaterThan(3);
    // The workers saw broken streams and nothing else: no run was given up on, because
    // reports cut off by a reset were resent on the next connection.
    const unexpected = Object.keys(result.workerWarnings).filter(
      (warning) =>
        !warning.startsWith("the stream to the engine failed") &&
        warning !== "the engine closed the stream",
    );
    expect(unexpected).toEqual([]);
    expect(result.engineErrors).toBe(0);
    expect(result.cleanExits).toBe(true);
  }, 180_000);
});
