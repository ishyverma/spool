import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../src/store/migrate.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const runId = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function rejectsWith(query: PromiseLike<unknown>, code: string, constraint: string) {
  return expect(query).rejects.toMatchObject({ code, constraint_name: constraint });
}

describe("migrations", () => {
  it("can be applied again without changing anything", async () => {
    await expect(applyMigrations(db.url)).resolves.toBeUndefined();
  });

  it("survive several engines migrating at the same moment", async () => {
    const fresh = await createTestDatabase();
    try {
      await fresh.sql`DROP SCHEMA public CASCADE`;
      await fresh.sql`CREATE SCHEMA public`;
      await fresh.sql`DROP SCHEMA drizzle CASCADE`;

      await Promise.all(Array.from({ length: 8 }, () => applyMigrations(fresh.url)));

      const [row] = await fresh.sql`SELECT to_regclass('public.tasks')::text AS name`;
      expect(row?.name).toBe("tasks");
    } finally {
      await fresh.drop();
    }
  });
});

describe("runs", () => {
  it("rejects an unknown status", async () => {
    await rejectsWith(
      db.sql`INSERT INTO runs (id, tenant_id, workflow, status, input)
             VALUES (${runId(1)}, 't', 'w', 'paused', '{}')`,
      CHECK_VIOLATION,
      "runs_status_check",
    );
  });
});

describe("idempotency_keys", () => {
  it("lets exactly one of many concurrent triggers claim a key", async () => {
    const attempts = await Promise.all(
      Array.from(
        { length: 100 },
        (_, n) => db.sql`
          INSERT INTO idempotency_keys (tenant_id, workflow, key, run_id, input_hash)
          VALUES ('t', 'w', 'same-key', ${runId(n)}, ${Buffer.from("hash")})
          ON CONFLICT (tenant_id, workflow, key) DO NOTHING
          RETURNING run_id`,
      ),
    );

    expect(attempts.filter((rows) => rows.length === 1)).toHaveLength(1);
  });
});

describe("tasks", () => {
  const insertTask = (n: number) =>
    db.sql`INSERT INTO tasks (run_id, queue, tenant_id, workflow)
           VALUES (${runId(n)}, 'default', 't', 'w')`;

  it("allows only one task per run", async () => {
    await insertTask(10);

    await rejectsWith(insertTask(10), UNIQUE_VIOLATION, "tasks_run_id_unique");
  });

  it.each([
    ["an owner without an expiry", "worker-1", null],
    ["an expiry without an owner", null, new Date()],
  ])("rejects a lease with %s", async (_case, owner, expiry) => {
    await rejectsWith(
      db.sql`INSERT INTO tasks (run_id, queue, tenant_id, workflow, lease_owner, lease_expires_at)
             VALUES (${runId(11)}, 'default', 't', 'w', ${owner}, ${expiry})`,
      CHECK_VIOLATION,
      "tasks_lease_check",
    );
  });

  it("is tuned for constant updates", async () => {
    const [row] = await db.sql`SELECT reloptions FROM pg_class WHERE oid = 'tasks'::regclass`;

    expect(row?.reloptions).toEqual(
      expect.arrayContaining(["fillfactor=70", "autovacuum_vacuum_scale_factor=0.01"]),
    );
  });

  it("indexes only the rows each loop scans", async () => {
    const rows = await db.sql<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'tasks'`;
    const definitions = new Map(rows.map((row) => [row.indexname, row.indexdef]));

    expect(definitions.get("tasks_fair")).toMatch(
      /\(queue, tenant_id, priority DESC.*, run_after\) WHERE \(lease_owner IS NULL\)/,
    );
    expect(definitions.has("tasks_ready")).toBe(false);
    expect(definitions.get("tasks_leases")).toMatch(
      /\(lease_expires_at\) WHERE \(lease_owner IS NOT NULL\)/,
    );
  });
});

describe("step journal", () => {
  const insertStep = (n: number, kind: string, status: string) =>
    db.sql`INSERT INTO steps (run_id, seq, name, kind, status, started_at, finished_at)
           VALUES (${runId(n)}, 0, 'plan', ${kind}, ${status}, now(), now())`;

  it("records a step once", async () => {
    await insertStep(20, "run", "succeeded");

    await rejectsWith(insertStep(20, "run", "succeeded"), UNIQUE_VIOLATION, "steps_run_id_seq_pk");
  });

  it("rejects an unknown kind", async () => {
    await rejectsWith(insertStep(21, "magic", "succeeded"), CHECK_VIOLATION, "steps_kind_check");
  });

  it.each([
    ["an llm step without its model and tokens", "llm", null, null],
    ["a run step with a model", "run", "m", 10],
    ["an llm step with a model but no tokens", "llm", "m", null],
  ])("rejects %s", async (_case, kind, model, tokens) => {
    await rejectsWith(
      db.sql`INSERT INTO steps (run_id, seq, name, kind, status, model, tokens_in, tokens_out,
                                started_at, finished_at)
             VALUES (${runId(24)}, 0, 'plan', ${kind}, 'succeeded', ${model}, ${tokens}, ${tokens},
                     now(), now())`,
      CHECK_VIOLATION,
      "steps_llm_check",
    );
  });

  it("rejects a status that is not final", async () => {
    await rejectsWith(insertStep(22, "run", "running"), CHECK_VIOLATION, "steps_status_check");
  });

  it("keeps every failed attempt and still records the later success", async () => {
    for (const failure of [1, 2]) {
      await db.sql`
        INSERT INTO step_attempts (run_id, seq, failure, error, started_at, finished_at)
        VALUES (${runId(23)}, 0, ${failure}, '{"code":"BOOM"}', now(), now())`;
    }
    await insertStep(23, "run", "succeeded");

    const [counts] = await db.sql`
      SELECT (SELECT count(*) FROM step_attempts WHERE run_id = ${runId(23)})::int AS failures,
             (SELECT count(*) FROM steps WHERE run_id = ${runId(23)})::int AS results`;
    expect(counts).toEqual({ failures: 2, results: 1 });
  });
});

describe("waits", () => {
  it("accepts a sleep with only a wake time", async () => {
    await expect(
      db.sql`INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, kind, wake_at)
             VALUES (${runId(30)}, 0, 't', 'default', 'w', 'sleep', now())`,
    ).resolves.toBeDefined();
  });

  it.each([
    ["an event wait without an event", "event", null],
    ["a sleep that names an event", "sleep", "approval"],
  ])("rejects %s", async (_case, kind, eventName) => {
    await rejectsWith(
      db.sql`INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, kind, wake_at,
                                event_name, match)
             VALUES (${runId(31)}, 0, 't', 'default', 'w', ${kind}, now(), ${eventName},
                     ${eventName === null ? null : db.sql.json({})})`,
      CHECK_VIOLATION,
      "waits_event_check",
    );
  });
});
