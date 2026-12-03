import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeaseLostError } from "../../src/domain/errors.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { completeTask } from "../../src/services/complete-task.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { releaseExpiredLeases } from "../../src/store/tasks.js";
import { isConnectionLoss, startBackendKiller, victimPool } from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  // An independent ledger: one row per committed move to succeeded, written by the
  // database inside the completing transaction, so it counts commits the client never
  // heard about and never counts ones that rolled back.
  await db.sql`CREATE TABLE finishes (run_id uuid NOT NULL, output jsonb)`;
  await db.sql`
    CREATE FUNCTION record_finish() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO finishes VALUES (NEW.id, NEW.output);
      RETURN NULL;
    END $$`;
  await db.sql`
    CREATE TRIGGER record_finish AFTER UPDATE ON runs
    FOR EACH ROW WHEN (NEW.status = 'succeeded') EXECUTE FUNCTION record_finish()`;
});

afterAll(async () => {
  await db.drop();
});

interface Token {
  readonly owner: string;
  readonly attempt: number;
}

async function seedRuns(queue: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const { runId } = await triggerRun(db.sql, {
      tenantId: "t",
      workflow: "w",
      queue,
      input: n,
      idempotencyKey: undefined,
    });
    ids.push(runId);
  }
  return ids;
}

async function finishesByRun(runIds: readonly string[]) {
  const rows = await db.sql<{ runId: string; finishes: number }[]>`
    SELECT r.id AS "runId", count(f.run_id)::int AS finishes
    FROM runs r LEFT JOIN finishes f ON f.run_id = r.id
    WHERE r.id = ANY(${[...runIds]}::uuid[])
    GROUP BY r.id`;
  return new Map(rows.map((row) => [row.runId, row.finishes]));
}

async function finalOutputs(runIds: readonly string[]) {
  const rows = await db.sql<{ runId: string; status: string; output: Token | null }[]>`
    SELECT id AS "runId", status, output FROM runs WHERE id = ANY(${[...runIds]}::uuid[])`;
  return new Map(rows.map((row) => [row.runId, row]));
}

describe("concurrent completions of one lease", () => {
  it("apply exactly one per run and reject the rest", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seedRuns(queue, 40);
    const tasks = await claimAssignments(
      db.sql,
      { workerId: "worker", queue, workflows: ["w"], maxTasks: 40 },
      30_000,
    );
    const metrics = createMetrics();
    const pool = victimPool(db.url, 40);
    const completers = 16;

    const outcomes = await Promise.all(
      tasks.flatMap((task) =>
        Array.from({ length: completers }, (_, n) =>
          completeTask(
            { sql: pool, metrics },
            { taskId: task.taskId, workerId: "worker", attempt: task.attempt, output: n },
          ).then(
            () => ({ runId: task.runId, won: n }),
            (error: unknown) => {
              if (error instanceof LeaseLostError) return { runId: task.runId, won: undefined };
              throw error;
            },
          ),
        ),
      ),
    ).finally(() => pool.end());

    expect(tasks).toHaveLength(40);
    const outputs = await finalOutputs(runIds);
    for (const runId of runIds) {
      const winners = outcomes.filter((o) => o.runId === runId && o.won !== undefined);
      expect(winners).toHaveLength(1);
      expect(outputs.get(runId)).toMatchObject({ status: "succeeded", output: winners[0]?.won });
    }
    expect([...(await finishesByRun(runIds)).values()].every((count) => count === 1)).toBe(true);
    const fenced = await metrics.fencedCompletions.get();
    expect(fenced.values[0]?.value).toBe(40 * (completers - 1));
  });
});

/**
 * Workers claim with leases that are either 1 ms (nearly always expired by the time the
 * completion arrives, so the worker is a zombie) or 5 s, while reapers return expired
 * tasks to the queue. Every run is claimed, lost and reclaimed many times, and zombie
 * completions race the completions of the workers that replaced them.
 */
async function churn(queue: string, options: { readonly tolerateConnectionLoss: boolean }) {
  const pool = victimPool(db.url, 24);
  const deps = { sql: pool, metrics: createMetrics() };
  const claims = new Map<string, Token[]>();
  const observedWins = new Map<string, Token[]>();
  let rejected = 0;
  let lostCalls = 0;
  let finished = false;
  const deadline = Date.now() + 45_000;

  async function guarded(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!options.tolerateConnectionLoss || !isConnectionLoss(error)) throw error;
      lostCalls++;
    }
  }

  async function settle(task: TaskAssignment, owner: string): Promise<void> {
    const token = { owner, attempt: task.attempt };
    claims.set(task.runId, [...(claims.get(task.runId) ?? []), token]);
    try {
      await completeTask(deps, {
        taskId: task.taskId,
        workerId: owner,
        attempt: task.attempt,
        output: token,
      });
      observedWins.set(task.runId, [...(observedWins.get(task.runId) ?? []), token]);
    } catch (error) {
      if (error instanceof LeaseLostError) rejected++;
      else throw error;
    }
  }

  const workers = Array.from({ length: 16 }, async (_, n) => {
    const owner = `worker-${String(n)}`;
    while (!finished) {
      if (Date.now() > deadline) throw new Error("runs did not all finish within 45 s");
      await guarded(async () => {
        const tasks = await claimAssignments(
          pool,
          { workerId: owner, queue, workflows: ["w"], maxTasks: 3 },
          Math.random() < 0.7 ? 1 : 5000,
        );
        if (tasks.length === 0) {
          const [row] = await pool<{ left: number }[]>`
            SELECT count(*)::int AS left FROM tasks WHERE queue = ${queue}`;
          if (row?.left === 0) finished = true;
        }
        for (const task of tasks) await guarded(() => settle(task, owner));
      });
    }
  });
  const reapers = Array.from({ length: 4 }, async () => {
    while (!finished) {
      await guarded(async () => {
        await releaseExpiredLeases(pool, 50);
      });
    }
  });

  try {
    await Promise.all([...workers, ...reapers]);
  } finally {
    finished = true;
    await pool.end();
  }
  return { claims, observedWins, rejected, lostCalls };
}

function expectEveryRunFinishedOnceByItsNewestClaim(
  runIds: readonly string[],
  claims: Map<string, Token[]>,
  finishes: Map<string, number>,
  outputs: Awaited<ReturnType<typeof finalOutputs>>,
): void {
  for (const runId of runIds) {
    const run = outputs.get(runId);
    expect(run?.status).toBe("succeeded");
    expect(finishes.get(runId)).toBe(1);
    const tokens = claims.get(runId) ?? [];
    // The output came from a real claim, and no claim seen later than the winner's exists:
    // a stale attempt never overwrote a newer one.
    expect(tokens).toContainEqual(run?.output);
    expect(Math.max(...tokens.map((t) => t.attempt))).toBe(run?.output?.attempt);
  }
}

describe("completions under lease churn", () => {
  it("finish every run exactly once, always by the newest attempt, rejecting every zombie", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seedRuns(queue, 150);

    const { claims, observedWins, rejected } = await churn(queue, {
      tolerateConnectionLoss: false,
    });

    expectEveryRunFinishedOnceByItsNewestClaim(
      runIds,
      claims,
      await finishesByRun(runIds),
      await finalOutputs(runIds),
    );
    for (const runId of runIds) expect(observedWins.get(runId)).toHaveLength(1);
    // Zombies really were exercised, not just possible.
    expect(rejected).toBeGreaterThan(100);
    for (const [runId, [win]] of observedWins) {
      expect((await finalOutputs([runId])).get(runId)?.output).toEqual(win);
    }
  });

  it("finish every run exactly once while database connections are being killed", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seedRuns(queue, 150);
    const killer = startBackendKiller(db.url, 5);

    let result: Awaited<ReturnType<typeof churn>>;
    try {
      result = await churn(queue, { tolerateConnectionLoss: true });
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
    }

    expect(result.lostCalls).toBeGreaterThan(0);
    // A claim whose reply was lost used a token no worker saw, and a completion whose
    // reply was lost may have committed, so the observed wins can be fewer than the runs.
    expectEveryRunFinishedOnceByItsNewestClaim(
      runIds,
      result.claims,
      await finishesByRun(runIds),
      await finalOutputs(runIds),
    );
    for (const wins of result.observedWins.values()) expect(wins).toHaveLength(1);
  });
});
