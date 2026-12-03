import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InvalidArgumentError,
  LeaseLostError,
  StepMismatchError,
} from "../../src/domain/errors.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { reportStep, reportSteps, type ReportStepCommand } from "../../src/services/report-step.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { renewLeases } from "../../src/store/tasks.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;
const metrics = createMetrics();
const deps = () => ({
  sql: db.sql,
  metrics,
  leaseMs: LEASE_MS,
  llmPrices: new Map([["m", { input: 1, output: 1 }]]),
});

async function claimed(count: number): Promise<TaskAssignment[]> {
  const queue = `q-${randomUUID()}`;
  for (let n = 0; n < count; n++) {
    await triggerRun(db.sql, {
      tenantId: "t",
      workflow: "w",
      queue,
      input: n,
      idempotencyKey: undefined,
    });
  }
  return claimAssignments(
    db.sql,
    { workerId: "worker-1", queue, workflows: ["w"], maxTasks: count },
    LEASE_MS,
  );
}

function report(
  task: TaskAssignment,
  overrides: Partial<ReportStepCommand> = {},
): ReportStepCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq: 0,
    name: "s0",
    output: { n: 0 },
    durationMs: 3,
    ...overrides,
  };
}

async function journal(runId: string) {
  return db.sql<{ seq: number; name: string; kind: string }[]>`
    SELECT seq, name, kind FROM steps WHERE run_id = ${runId} ORDER BY seq`;
}

describe("a batch of step reports", () => {
  it("judges each report on its own: one refusal never fails the others", async () => {
    const tasks = await claimed(6);
    const [fresh, stale, repeat, renamed, skipped, model] = tasks;
    if (!fresh || !stale || !repeat || !renamed || !skipped || !model) throw new Error("6 tasks");
    // Recorded before the batch: the repeat and the renamed report target seq 0 again.
    await reportStep(deps(), report(repeat));
    await reportStep(deps(), report(renamed));

    const outcomes = await reportSteps(deps(), [
      report(fresh),
      report(stale, { attempt: stale.attempt + 1 }),
      report(repeat),
      report(renamed, { name: "not-s0" }),
      report(skipped, { seq: 3 }),
      report(model, { llm: { model: "m", inputTokens: 10, outputTokens: 5 } }),
    ]);

    expect(outcomes[0]).toEqual({ ok: true, value: { recorded: true } });
    const errorAt = (index: number) => {
      const outcome = outcomes[index];
      return outcome !== undefined && !outcome.ok ? outcome.error : undefined;
    };
    expect(errorAt(1)).toBeInstanceOf(LeaseLostError);
    expect(outcomes[2]).toEqual({ ok: true, value: { recorded: false } });
    expect(errorAt(3)).toBeInstanceOf(StepMismatchError);
    expect(errorAt(4)).toBeInstanceOf(InvalidArgumentError);
    expect(outcomes[5]).toEqual({ ok: true, value: { recorded: true } });

    expect(await journal(fresh.runId)).toEqual([{ seq: 0, name: "s0", kind: "run" }]);
    expect(await journal(stale.runId)).toEqual([]);
    expect(await journal(repeat.runId)).toEqual([{ seq: 0, name: "s0", kind: "run" }]);
    expect(await journal(renamed.runId)).toEqual([{ seq: 0, name: "s0", kind: "run" }]);
    expect(await journal(skipped.runId)).toEqual([]);
    expect(await journal(model.runId)).toEqual([{ seq: 0, name: "s0", kind: "llm" }]);

    const statuses = await db.sql<{ id: string; status: string }[]>`
      SELECT id, status FROM runs WHERE id = ANY(${tasks.map((t) => t.runId)}::uuid[])`;
    const status = new Map(statuses.map((r) => [r.id, r.status]));
    expect(status.get(fresh.runId)).toBe("running");
    expect(status.get(stale.runId)).toBe("queued");
    expect(status.get(skipped.runId)).toBe("queued");
  });

  it("renews the leases of reports that recorded or repeated a step, and no others", async () => {
    const [recorded, repeated, refused] = await claimed(3);
    if (!recorded || !repeated || !refused) throw new Error("3 tasks");
    await reportStep(deps(), report(repeated));
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() + interval '1 second', step_failures = 2
      WHERE id = ANY(${[recorded.taskId, repeated.taskId, refused.taskId]}::bigint[])`;

    await reportSteps(deps(), [report(recorded), report(repeated), report(refused, { seq: 5 })]);

    const leases = await db.sql<{ id: string; secondsLeft: number; stepFailures: number }[]>`
      SELECT id::text AS id, extract(epoch FROM lease_expires_at - now())::float8 AS "secondsLeft",
             step_failures AS "stepFailures"
      FROM tasks WHERE id = ANY(${[recorded.taskId, repeated.taskId, refused.taskId]}::bigint[])`;
    const byId = new Map(leases.map((l) => [l.id, l]));
    expect(byId.get(recorded.taskId)?.secondsLeft).toBeGreaterThan(25);
    expect(byId.get(recorded.taskId)?.stepFailures).toBe(0);
    expect(byId.get(repeated.taskId)?.secondsLeft).toBeGreaterThan(25);
    // A repeat changes nothing but the lease: its failure count stands.
    expect(byId.get(repeated.taskId)?.stepFailures).toBe(2);
    expect(byId.get(refused.taskId)?.secondsLeft).toBeLessThan(2);
  });

  it(
    "never deadlocks when concurrent batches lock the same tasks in different orders",
    { timeout: 120_000 },
    async () => {
      const tasks = await claimed(200);
      await reportSteps(
        deps(),
        tasks.map((task) => report(task)),
      );
      await db.sql`ANALYZE tasks`;
      const shuffled = () => tasks.toSorted(() => Math.random() - 0.5);

      // Every batch repeats each task's recorded step, so each locks all 200 rows; several
      // rounds of 12 batches at once, each in its own order.
      for (let round = 0; round < 5; round++) {
        const batches = await Promise.allSettled(
          Array.from({ length: 12 }, () =>
            reportSteps(
              deps(),
              shuffled().map((task) => report(task)),
            ),
          ),
        );
        expect(batches.filter((b) => b.status === "rejected")).toEqual([]);
      }
    },
  );

  it(
    "never deadlocks with heartbeats renewing the same leases in other orders",
    { timeout: 120_000 },
    async () => {
      const tasks = await claimed(200);
      await reportSteps(
        deps(),
        tasks.map((task) => report(task)),
      );
      const shuffled = () => tasks.toSorted(() => Math.random() - 0.5);
      const heartbeat = () =>
        renewLeases(
          db.sql,
          "worker-1",
          shuffled().map((task) => ({ taskId: task.taskId, attempt: task.attempt })),
          LEASE_MS,
        );

      // Heartbeats and step-report batches racing over the same rows, as under load.
      for (let round = 0; round < 5; round++) {
        const outcomes = await Promise.allSettled([
          ...Array.from({ length: 6 }, heartbeat),
          ...Array.from({ length: 6 }, () =>
            reportSteps(
              deps(),
              shuffled().map((task) => report(task)),
            ),
          ),
        ]);
        expect(outcomes.filter((o) => o.status === "rejected")).toEqual([]);
      }
    },
  );

  it("refuses two reports for one task in a batch, which would race on its journal", async () => {
    const [task] = await claimed(1);
    if (!task) throw new Error("1 task");
    await expect(
      reportSteps(deps(), [report(task), report(task, { seq: 1, name: "s1" })]),
    ).rejects.toThrow(/at most one report per task/);
  });
});
