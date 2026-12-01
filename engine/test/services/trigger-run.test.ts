import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflictError } from "../../src/domain/errors.js";
import { triggerRun, type TriggerRunCommand } from "../../src/services/trigger-run.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

/** A tenant of its own per test keeps tests independent within the shared database. */
function command(overrides: Partial<TriggerRunCommand> = {}): TriggerRunCommand {
  return {
    tenantId: `tenant-${randomUUID()}`,
    workflow: "research-agent",
    queue: "default",
    input: { topic: "postgres queues" },
    idempotencyKey: undefined,
    ...overrides,
  };
}

async function countRows(tenantId: string) {
  const [row] = await db.sql<{ runs: number; tasks: number; keys: number }[]>`
    SELECT (SELECT count(*) FROM runs WHERE tenant_id = ${tenantId})::int AS runs,
           (SELECT count(*) FROM tasks WHERE tenant_id = ${tenantId})::int AS tasks,
           (SELECT count(*) FROM idempotency_keys WHERE tenant_id = ${tenantId})::int AS keys`;
  return row;
}

describe("triggerRun", () => {
  it("creates a queued run and one runnable task for it", async () => {
    const cmd = command({ queue: "agents" });

    const result = await triggerRun(db.sql, cmd);

    expect(result.created).toBe(true);
    const [run] = await db.sql`
      SELECT status, workflow, input FROM runs WHERE id = ${result.runId}`;
    expect(run).toEqual({ status: "queued", workflow: "research-agent", input: cmd.input });
    const [task] = await db.sql`
      SELECT queue, tenant_id, workflow, lease_owner, attempt, run_after <= now() AS runnable
      FROM tasks WHERE run_id = ${result.runId}`;
    expect(task).toEqual({
      queue: "agents",
      tenant_id: cmd.tenantId,
      workflow: "research-agent",
      lease_owner: null,
      attempt: 0,
      runnable: true,
    });
  });

  it("assigns time-ordered UUIDv7 run ids", async () => {
    const first = await triggerRun(db.sql, command());
    const second = await triggerRun(db.sql, command());

    expect(first.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/);
    expect(second.runId > first.runId).toBe(true);
  });

  it("creates a separate run for each trigger without a key", async () => {
    const cmd = command();

    await triggerRun(db.sql, cmd);
    await triggerRun(db.sql, cmd);

    expect(await countRows(cmd.tenantId)).toEqual({ runs: 2, tasks: 2, keys: 0 });
  });

  it("returns the existing run when a key is reused with the same input", async () => {
    const cmd = command({ idempotencyKey: "order-42", input: { a: 1, b: [true, null] } });

    const first = await triggerRun(db.sql, cmd);
    // Same JSON value with keys in another order.
    const second = await triggerRun(db.sql, { ...cmd, input: { b: [true, null], a: 1 } });

    expect(second).toEqual({ runId: first.runId, created: false });
    expect(await countRows(cmd.tenantId)).toEqual({ runs: 1, tasks: 1, keys: 1 });
  });

  it("rejects a reused key with different input", async () => {
    const cmd = command({ idempotencyKey: "order-42" });
    await triggerRun(db.sql, cmd);

    await expect(triggerRun(db.sql, { ...cmd, input: { topic: "other" } })).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect(await countRows(cmd.tenantId)).toEqual({ runs: 1, tasks: 1, keys: 1 });
  });

  it("scopes keys to tenant and workflow", async () => {
    const cmd = command({ idempotencyKey: "same" });

    const runs = await Promise.all([
      triggerRun(db.sql, cmd),
      triggerRun(db.sql, { ...cmd, workflow: "other-workflow" }),
      triggerRun(db.sql, { ...cmd, tenantId: `${cmd.tenantId}-b` }),
    ]);

    expect(new Set(runs.map((run) => run.runId)).size).toBe(3);
    expect(runs.every((run) => run.created)).toBe(true);
  });

  it("leaves nothing behind when a write fails part-way, and the key stays usable", async () => {
    const cmd = command({ idempotencyKey: "retry-me", tenantId: `doomed-${randomUUID()}` });
    // A real database failure on the last write of the transaction.
    await db.sql`
      CREATE FUNCTION fail_doomed_task() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tenant_id LIKE 'doomed-%' THEN RAISE EXCEPTION 'injected failure'; END IF;
        RETURN NEW;
      END $$`;
    await db.sql`
      CREATE TRIGGER fail_doomed_task BEFORE INSERT ON tasks
      FOR EACH ROW EXECUTE FUNCTION fail_doomed_task()`;

    try {
      await expect(triggerRun(db.sql, cmd)).rejects.toThrow("injected failure");
      expect(await countRows(cmd.tenantId)).toEqual({ runs: 0, tasks: 0, keys: 0 });
    } finally {
      await db.sql`DROP TRIGGER fail_doomed_task ON tasks`;
      await db.sql`DROP FUNCTION fail_doomed_task()`;
    }

    await expect(triggerRun(db.sql, cmd)).resolves.toMatchObject({ created: true });
  });
});

describe("triggerRun under contention", () => {
  it("creates exactly one run for 100 concurrent triggers with the same key", async () => {
    const cmd = command({ idempotencyKey: "webhook-delivery-7" });
    const pool = postgres(db.url, { max: 50 });

    try {
      const results = await Promise.all(Array.from({ length: 100 }, () => triggerRun(pool, cmd)));

      expect(new Set(results.map((result) => result.runId)).size).toBe(1);
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(await countRows(cmd.tenantId)).toEqual({ runs: 1, tasks: 1, keys: 1 });
    } finally {
      await pool.end();
    }
  });

  it("accepts only triggers whose input matches the winner when inputs race", async () => {
    const cmd = command({ idempotencyKey: "racing" });
    const pool = postgres(db.url, { max: 50 });
    const inputs = Array.from({ length: 100 }, (_, n) => ({ variant: n % 2 }));

    try {
      const outcomes = await Promise.allSettled(
        inputs.map((input) => triggerRun(pool, { ...cmd, input })),
      );

      const [run] = await db.sql<{ variant: number }[]>`
        SELECT (input->>'variant')::int AS variant FROM runs WHERE tenant_id = ${cmd.tenantId}`;
      outcomes.forEach((outcome, n) => {
        if (inputs[n]?.variant === run?.variant) {
          expect(outcome.status).toBe("fulfilled");
        } else {
          const result: unknown = outcome.status === "rejected" ? outcome.reason : outcome.value;
          expect(result).toBeInstanceOf(IdempotencyConflictError);
        }
      });
      expect(await countRows(cmd.tenantId)).toEqual({ runs: 1, tasks: 1, keys: 1 });
    } finally {
      await pool.end();
    }
  });
});
