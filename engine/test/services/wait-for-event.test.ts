import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeaseLostError } from "../../src/domain/errors.js";
import type { JsonValue } from "../../src/domain/json.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { sendEvent } from "../../src/services/send-event.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { waitForEvent, type WaitForEventCommand } from "../../src/services/wait-for-event.js";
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
  return { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS };
}

async function claim(queue: string, workerId = "worker-1"): Promise<TaskAssignment[]> {
  return claimAssignments(db.sql, { workerId, queue, workflows: ["w"], maxTasks: 1000 }, LEASE_MS);
}

/** A claimed run of its own tenant, so events in one test never reach another's runs. */
async function claimedRun(tenantId = `t-${randomUUID()}`) {
  const queue = `q-${randomUUID()}`;
  await triggerRun(db.sql, {
    tenantId,
    workflow: "w",
    queue,
    input: {},
    idempotencyKey: undefined,
  });
  const [task] = await claim(queue);
  if (task === undefined) throw new Error("nothing to claim");
  return { queue, task, tenantId };
}

function wait(
  task: TaskAssignment,
  overrides: Partial<WaitForEventCommand> = {},
): WaitForEventCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq: 0,
    name: "(wait:approval)",
    eventName: "approval",
    match: { runId: task.runId },
    timeoutMs: 3_600_000,
    ...overrides,
  };
}

function send(tenantId: string, payload: JsonValue, name = "approval") {
  return sendEvent(db.sql, { tenantId, name, payload });
}

async function runState(runId: string) {
  const [run] = await db.sql<{ status: string }[]>`SELECT status FROM runs WHERE id = ${runId}`;
  const tasks = await db.sql<{ leaseOwner: string | null }[]>`
    SELECT lease_owner AS "leaseOwner" FROM tasks WHERE run_id = ${runId}`;
  const waits = await db.sql<{ kind: string; stepName: string | null }[]>`
    SELECT kind, step_name AS "stepName" FROM waits WHERE run_id = ${runId}`;
  const steps = await db.sql<{ seq: number; name: string; kind: string; output: unknown }[]>`
    SELECT seq, name, kind, output FROM steps WHERE run_id = ${runId} ORDER BY seq`;
  const deliveries = await db.sql<{ eventId: string }[]>`
    SELECT event_id::text AS "eventId" FROM event_deliveries WHERE run_id = ${runId}`;
  return { status: run?.status, tasks, waits, steps, deliveries };
}

describe("waitForEvent", () => {
  it("parks the run with no task when no event has arrived", async () => {
    const { task } = await claimedRun();

    expect(await waitForEvent(deps(), wait(task))).toBe("waiting");

    const state = await runState(task.runId);
    expect(state.status).toBe("waiting");
    expect(state.tasks).toEqual([]);
    expect(state.waits).toEqual([{ kind: "event", stepName: "(wait:approval)" }]);
    expect(state.steps).toEqual([]);
  });

  it("is resumed by a matching event, with the payload recorded as the wait's step", async () => {
    const { queue, task, tenantId } = await claimedRun();
    await waitForEvent(deps(), wait(task));

    const sent = await send(tenantId, { runId: task.runId, approved: true });

    expect(sent.resumedRunIds).toEqual([task.runId]);
    const state = await runState(task.runId);
    expect(state.status).toBe("queued");
    expect(state.waits).toEqual([]);
    expect(state.steps).toEqual([
      {
        seq: 0,
        name: "(wait:approval)",
        kind: "wait_event",
        output: { runId: task.runId, approved: true },
      },
    ]);
    expect(state.deliveries).toEqual([{ eventId: sent.eventId }]);
    const [resumed] = await claim(queue, "worker-2");
    expect(resumed?.journal).toEqual([
      { seq: 0, name: "(wait:approval)", output: { runId: task.runId, approved: true } },
    ]);
  });

  it.each([
    ["a payload that does not contain the match", "same", "approval", { runId: "another run" }],
    ["another event name", "same", "payment", "own"],
    ["another tenant", "other", "approval", "own"],
  ] as const)("is not resumed by %s", async (_case, tenant, name, payload) => {
    const { task, tenantId } = await claimedRun();
    await waitForEvent(deps(), wait(task));

    const sent = await send(
      tenant === "same" ? tenantId : `t-${randomUUID()}`,
      payload === "own" ? { runId: task.runId } : payload,
      name,
    );

    expect(sent.resumedRunIds).toEqual([]);
    expect((await runState(task.runId)).status).toBe("waiting");
  });

  it("takes an event that arrived after the run started but before the wait", async () => {
    const { queue, task, tenantId } = await claimedRun();
    const sent = await send(tenantId, { runId: task.runId, approved: true });
    expect(sent.resumedRunIds).toEqual([]);

    expect(await waitForEvent(deps(), wait(task))).toBe("received");

    const state = await runState(task.runId);
    expect(state.status).toBe("running");
    expect(state.waits).toEqual([]);
    // Released, not deleted: claimable at once, and the journal has the payload.
    expect(state.tasks).toEqual([{ leaseOwner: null }]);
    expect(state.steps[0]?.output).toEqual({ runId: task.runId, approved: true });
    expect(state.deliveries).toEqual([{ eventId: sent.eventId }]);
    const [next] = await claim(queue, "worker-2");
    expect(next?.attempt).toBe(task.attempt + 1);
  });

  it("does not take an event sent before the run was created", async () => {
    const tenantId = `t-${randomUUID()}`;
    await send(tenantId, { anyone: true });
    const { task } = await claimedRun(tenantId);

    expect(await waitForEvent(deps(), wait(task, { match: {} }))).toBe("waiting");
  });

  it("gives each event to a run once: a second wait for the same event keeps waiting", async () => {
    const { queue, task, tenantId } = await claimedRun();
    await send(tenantId, { runId: task.runId });
    expect(await waitForEvent(deps(), wait(task))).toBe("received");

    const [again] = await claim(queue, "worker-2");
    if (again === undefined) throw new Error("not claimable");
    expect(await waitForEvent(deps(), wait(again, { workerId: "worker-2", seq: 1 }))).toBe(
      "waiting",
    );
  });

  it("resumes every run one event matches", async () => {
    const tenantId = `t-${randomUUID()}`;
    const runs = await Promise.all([claimedRun(tenantId), claimedRun(tenantId)]);
    for (const { task } of runs) await waitForEvent(deps(), wait(task, { match: {} }));

    const sent = await send(tenantId, { broadcast: true });

    expect(sent.resumedRunIds.toSorted()).toEqual(runs.map((r) => r.task.runId).toSorted());
  });

  it("records a timeout as the wait's step with a null output, and queues the run", async () => {
    const { task } = await claimedRun();
    await waitForEvent(deps(), wait(task, { timeoutMs: 0 }));

    expect(await wakeDueWaits(db.sql, 1000)).toContain(task.runId);

    const state = await runState(task.runId);
    expect(state.status).toBe("queued");
    expect(state.steps).toEqual([
      { seq: 0, name: "(wait:approval)", kind: "wait_event", output: null },
    ]);
    expect(state.deliveries).toEqual([]);
  });

  it("rejects a worker that lost its lease, and changes nothing", async () => {
    const { task } = await claimedRun();
    await expect(
      waitForEvent(deps(), wait(task, { attempt: task.attempt + 1 })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const state = await runState(task.runId);
    expect(state.status).toBe("queued");
    expect(state.waits).toEqual([]);
  });
});

describe("waits and events racing", () => {
  it("never misses an event sent while its wait is being registered (200 races)", async () => {
    const tenantId = `t-${randomUUID()}`;
    const runs = await Promise.all(Array.from({ length: 200 }, () => claimedRun(tenantId)));

    await Promise.all(
      runs.flatMap(({ task }) => [
        waitForEvent(deps(), wait(task)),
        send(tenantId, { runId: task.runId }),
      ]),
    );

    // Each run got its event: either the wait found it, or the event found the wait.
    const stuck = await db.sql<{ id: string }[]>`
      SELECT id FROM runs WHERE id = ANY(${runs.map((r) => r.task.runId)}::uuid[])
        AND status = 'waiting'`;
    expect(stuck).toEqual([]);
    const [row] = await db.sql<{ steps: number; deliveries: number }[]>`
      SELECT (SELECT count(*) FROM steps WHERE run_id = ANY(${runs.map((r) => r.task.runId)}::uuid[]))::int AS steps,
             (SELECT count(*) FROM event_deliveries WHERE run_id = ANY(${runs.map((r) => r.task.runId)}::uuid[]))::int AS deliveries`;
    expect(row).toEqual({ steps: 200, deliveries: 200 });
  });

  it("ends a wait exactly once when its event and its timeout race (100 runs)", async () => {
    const tenantId = `t-${randomUUID()}`;
    const runs = await Promise.all(Array.from({ length: 100 }, () => claimedRun(tenantId)));
    for (const { task } of runs) await waitForEvent(deps(), wait(task, { timeoutMs: 0 }));

    const [events] = await Promise.all([
      Promise.all(runs.map(({ task }) => send(tenantId, { runId: task.runId }))),
      wakeDueWaits(db.sql, 1000),
    ]);

    const ids = runs.map((r) => r.task.runId);
    const [row] = await db.sql<{ steps: number; tasks: number; waits: number }[]>`
      SELECT (SELECT count(*) FROM steps WHERE run_id = ANY(${ids}::uuid[]))::int AS steps,
             (SELECT count(*) FROM tasks WHERE run_id = ANY(${ids}::uuid[]))::int AS tasks,
             (SELECT count(*) FROM waits WHERE run_id = ANY(${ids}::uuid[]))::int AS waits`;
    expect(row).toEqual({ steps: 100, tasks: 100, waits: 0 });
    // Every wait went one way or the other, and the outputs say which.
    const resumedByEvent = events.reduce((sum, e) => sum + e.resumedRunIds.length, 0);
    const [timedOut] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM steps
      WHERE run_id = ANY(${ids}::uuid[]) AND output = 'null'::jsonb`;
    expect(resumedByEvent + (timedOut?.count ?? 0)).toBe(100);
  });

  it("resumes a waiting run once when 16 copies of its event arrive together", async () => {
    const { task, tenantId } = await claimedRun();
    await waitForEvent(deps(), wait(task));

    const sent = await Promise.all(
      Array.from({ length: 16 }, () => send(tenantId, { runId: task.runId })),
    );

    expect(sent.reduce((sum, e) => sum + e.resumedRunIds.length, 0)).toBe(1);
    const state = await runState(task.runId);
    expect(state.steps).toHaveLength(1);
    expect(state.tasks).toHaveLength(1);
  });
});
