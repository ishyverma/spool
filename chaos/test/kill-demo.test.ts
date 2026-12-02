import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../engine/test/support/database.js";
import { runKillDemo } from "../src/kill-demo/demo.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("the kill -9 demo", () => {
  it("resumes a run on a second worker after its first worker is killed mid-step", async () => {
    const story: string[] = [];

    const result = await runKillDemo({
      databaseUrl: db.url,
      stepMs: 600,
      leaseSeconds: 1,
      narrate: (line) => story.push(line),
    });

    const failed = result.checks.filter((c) => !c.passed);
    // On failure, the story shows what happened.
    expect(failed, story.join("\n")).toEqual([]);
    expect(result.checks).toHaveLength(10);
    // Lease (1 s) plus the reaper interval and the claim: the PRD's lease + 1 s target, plus
    // the second worker's process start.
    expect(result.recoveryMs).toBeLessThan(5000);
  });
});
