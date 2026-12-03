import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InvalidArgumentError,
  LeaseLostError,
  StepMismatchError,
} from "../../src/domain/errors.js";
import { MAX_SLEEP_MS } from "../../src/domain/sleep.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { reportStep } from "../../src/services/report-step.js";
import { sleepRun, type SleepRunCommand } from "../../src/services/sleep-run.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { wakeDueWaits } from "../../src/store/waits.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;

function deps() {
  return { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS, llmPrices: new Map() };
}

async function claim(queue: string, workerId = "worker-1"): Promise<TaskAssignment[]> {
  return claimAssignments(db.sql, { workerId, queue, workflows: ["w"], maxTasks: 10 }, LEASE_MS);
}

async function claimedRun() {
  const queue = `q-${randomUUID()}`;
  await triggerRun(db.sql, {
    tenantId: "tenant-a",
    workflow: "w",
    queue,
    input: { topic: "sleep" },
    idempotencyKey: undefined,
  });
  const [task] = await claim(queue);
  if (task === undefined) throw new Error("nothing to claim");
  return { queue, task };
}

function sleep(
  task: TaskAssignment,
  seq: number,
  overrides: Partial<SleepRunCommand> = {},
): SleepRunCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq,
    name: "(sleep)",
    durationMs: 60_000,
    ...overrides,
  };
}

async function runState(runId: string) {
  const [run] = await db.sql<{ status: string }[]>`SELECT status FROM runs WHERE id = ${runId}`;
  const tasks = await db.sql<{ leaseOwner: string | null }[]>`
    SELECT lease_owner AS "leaseOwner" FROM tasks WHERE run_id = ${runId}`;
  const waits = await db.sql<
    { seq: number; tenantId: string; queue: string; workflow: string; kind: string }[]
  >`
    SELECT seq, tenant_id AS "tenantId", queue, workflow, kind FROM waits WHERE run_id = ${runId}`;
  const steps = await db.sql<{ seq: number; name: string; kind: string; output: unknown }[]>`
    SELECT seq, name, kind, output FROM steps WHERE run_id = ${runId} ORDER BY seq`;
  return { status: run?.status, tasks, waits, steps };
}

/** Moves a run's wake time into the past, as the passing of time would. */
async function makeDue(runId: string): Promise<void> {
  await db.sql`UPDATE waits SET wake_at = now() - interval '1 millisecond' WHERE run_id = ${runId}`;
}

describe("sleepRun", () => {
  it("records the sleep, gives up the task and parks the run, all at once", async () => {
    const { queue, task } = await claimedRun();
    await reportStep(deps(), {
      taskId: task.taskId,
      workerId: "worker-1",
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      output: { plan: 1 },
      durationMs: 5,
    });

    await sleepRun(deps(), sleep(task, 1));

    const state = await runState(task.runId);
    expect(state.status).toBe("sleeping");
    // Nothing leased, nothing claimable: a sleeping run holds no worker.
    expect(state.tasks).toEqual([]);
    expect(await claim(queue, "worker-2")).toEqual([]);
    expect(state.waits).toEqual([
      { seq: 1, tenantId: "tenant-a", queue, workflow: "w", kind: "sleep" },
    ]);
    expect(state.steps).toEqual([
      { seq: 0, name: "plan", kind: "run", output: { plan: 1 } },
      { seq: 1, name: "(sleep)", kind: "sleep", output: null },
    ]);
  });

  it("lets a run sleep before its first step", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0));
    expect((await runState(task.runId)).status).toBe("sleeping");
  });

  it("sets the wake time from the database clock", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: 90_000 }));
    const [row] = await db.sql<{ secondsLeft: number }[]>`
      SELECT extract(epoch FROM wake_at - now())::float8 AS "secondsLeft"
      FROM waits WHERE run_id = ${task.runId}`;
    // The statement ran moments ago, by the same clock.
    expect(row?.secondsLeft).toBeGreaterThan(85);
    expect(row?.secondsLeft).toBeLessThanOrEqual(90);
  });

  it("accepts the longest sleep", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: MAX_SLEEP_MS }));
    const [row] = await db.sql<{ days: number }[]>`
      SELECT round(extract(epoch FROM wake_at - now()) / 86400)::int AS days
      FROM waits WHERE run_id = ${task.runId}`;
    expect(row?.days).toBe(365);
  });

  it("rejects a worker that lost its lease, and changes nothing", async () => {
    const { task } = await claimedRun();
    const metrics = createMetrics();
    await expect(
      sleepRun({ sql: db.sql, metrics }, sleep(task, 0, { attempt: task.attempt + 1 })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(
      sleepRun({ sql: db.sql, metrics }, sleep(task, 0, { workerId: "someone-else" })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const state = await runState(task.runId);
    expect(state.status).toBe("queued");
    expect(state.tasks).toHaveLength(1);
    expect(state.waits).toEqual([]);
    expect((await metrics.fencedCompletions.get()).values[0]?.value).toBe(2);
  });

  it("answers a resend of a recorded sleep with LEASE_LOST: the first copy gave the task up", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0));
    await expect(sleepRun(deps(), sleep(task, 0))).rejects.toBeInstanceOf(LeaseLostError);
    expect((await runState(task.runId)).waits).toHaveLength(1);
  });

  it.each([
    ["a sleep where the journal has another step", 0, "(sleep)", StepMismatchError],
    ["a sleep at a recorded position under the same name", 0, "plan", InvalidArgumentError],
    ["a sleep that skips a position", 2, "(sleep)", InvalidArgumentError],
  ])("refuses %s, and changes nothing", async (_case, seq, name, errorClass) => {
    const { task } = await claimedRun();
    await reportStep(deps(), {
      taskId: task.taskId,
      workerId: "worker-1",
      attempt: task.attempt,
      seq: 0,
      name: "plan",
      output: null,
      durationMs: 1,
    });
    await expect(sleepRun(deps(), sleep(task, seq, { name }))).rejects.toBeInstanceOf(errorClass);
    const state = await runState(task.runId);
    expect(state.status).toBe("running");
    expect(state.tasks).toHaveLength(1);
    expect(state.waits).toEqual([]);
    expect(state.steps).toHaveLength(1);
  });
});

describe("wakeDueWaits", () => {
  it("leaves a run asleep until its wake time, then queues it with its journal", async () => {
    const { queue, task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0));

    expect(await wakeDueWaits(db.sql, 1000)).not.toContain(task.runId);
    expect((await runState(task.runId)).status).toBe("sleeping");

    await makeDue(task.runId);
    expect(await wakeDueWaits(db.sql, 1000)).toContain(task.runId);
    const state = await runState(task.runId);
    expect(state.status).toBe("queued");
    expect(state.waits).toEqual([]);
    expect(state.tasks).toEqual([{ leaseOwner: null }]);

    // Any worker may take it now; the journal tells it the sleep is done.
    const [woken] = await claim(queue, "worker-2");
    expect(woken?.runId).toBe(task.runId);
    expect(woken?.journal).toEqual([{ seq: 0, name: "(sleep)", output: null }]);
  });

  it("wakes a zero-length sleep on the next sweep", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: 0 }));
    expect(await wakeDueWaits(db.sql, 1000)).toContain(task.runId);
  });

  it("wakes a run once, however often it is swept", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: 0 }));
    expect(await wakeDueWaits(db.sql, 1000)).toContain(task.runId);
    expect(await wakeDueWaits(db.sql, 1000)).not.toContain(task.runId);
    expect((await runState(task.runId)).tasks).toHaveLength(1);
  });

  it("drops the wait of a run that is no longer sleeping, without queueing it", async () => {
    const { task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: 0 }));
    await db.sql`UPDATE runs SET status = 'cancelled' WHERE id = ${task.runId}`;
    expect(await wakeDueWaits(db.sql, 1000)).not.toContain(task.runId);
    const state = await runState(task.runId);
    expect(state.status).toBe("cancelled");
    expect(state.waits).toEqual([]);
    expect(state.tasks).toEqual([]);
  });

  it("lets the woken run sleep again", async () => {
    const { queue, task } = await claimedRun();
    await sleepRun(deps(), sleep(task, 0, { durationMs: 0 }));
    await wakeDueWaits(db.sql, 1000);
    const [woken] = await claim(queue, "worker-2");
    if (woken === undefined) throw new Error("woken run was not claimable");
    await sleepRun(deps(), sleep(woken, 1, { workerId: "worker-2", name: "(sleep)" }));
    const state = await runState(task.runId);
    expect(state.status).toBe("sleeping");
    expect(state.steps.map((s) => s.kind)).toEqual(["sleep", "sleep"]);
  });

  it("refuses a batch size that is not a positive integer", async () => {
    await expect(wakeDueWaits(db.sql, 0)).rejects.toBeInstanceOf(RangeError);
  });
});
