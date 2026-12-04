import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getRunDetail, listRuns, MAX_RUNS_PAGE } from "../../src/store/run-views.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

/** Runs for one fresh tenant, oldest first, so tests sharing the database stay apart. */
async function seed(
  count: number,
  options: { workflow?: (n: number) => string; status?: (n: number) => string } = {},
): Promise<{ tenant: string; ids: string[] }> {
  const tenant = `t-${randomUUID()}`;
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const status = options.status?.(n) ?? "queued";
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO runs (id, tenant_id, workflow, status, input, error)
      VALUES (uuidv7(), ${tenant}, ${options.workflow?.(n) ?? "w"}, ${status}, '{}'::jsonb,
              ${status === "failed" ? db.sql.json({ reason: "non_retryable" }) : null})
      RETURNING id`;
    if (row === undefined) throw new Error("no run inserted");
    ids.push(row.id);
  }
  return { tenant, ids };
}

describe("run listings", () => {
  it("lists newest first and pages through every run exactly once", async () => {
    const { tenant, ids } = await seed(7);
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await listRuns(db.sql, {
        tenantId: tenant,
        limit: 3,
        ...(before === undefined ? {} : { before }),
      });
      seen.push(...page.runs.map((r) => r.id));
      const last = page.runs.at(-1);
      if (!page.more || last === undefined) break;
      before = last.id;
    }

    expect(seen).toEqual(ids.toReversed());
  });

  it("keeps paging correct while new runs arrive", async () => {
    const { tenant, ids } = await seed(4);
    const first = await listRuns(db.sql, { tenantId: tenant, limit: 2 });
    // Newer runs are created between pages: they belong before the first page, not in the next.
    await db.sql`
      INSERT INTO runs (id, tenant_id, workflow, status, input)
      VALUES (uuidv7(), ${tenant}, 'w', 'queued', '{}'::jsonb)`;
    const second = await listRuns(db.sql, {
      tenantId: tenant,
      limit: 2,
      before: first.runs.at(-1)?.id ?? "",
    });

    expect([...first.runs, ...second.runs].map((r) => r.id)).toEqual(ids.toReversed());
    expect(second.more).toBe(false);
  });

  it("filters by workflow and status, and finds failed runs by their error", async () => {
    const { tenant, ids } = await seed(6, {
      workflow: (n) => (n % 2 === 0 ? "even" : "odd"),
      status: (n) => (n < 2 ? "failed" : "succeeded"),
    });

    const byWorkflow = await listRuns(db.sql, { tenantId: tenant, workflow: "odd", limit: 10 });
    const failed = await listRuns(db.sql, { tenantId: tenant, status: "failed", limit: 10 });
    const both = await listRuns(db.sql, {
      tenantId: tenant,
      workflow: "even",
      status: "succeeded",
      limit: 10,
    });

    expect(byWorkflow.runs.map((r) => r.id)).toEqual([ids[5], ids[3], ids[1]]);
    expect(failed.runs.map((r) => r.id)).toEqual([ids[1], ids[0]]);
    expect(both.runs.map((r) => r.id)).toEqual([ids[4], ids[2]]);
  });

  it("lists across tenants when no tenant is given", async () => {
    const a = await seed(1);
    const b = await seed(1);
    const page = await listRuns(db.sql, { limit: MAX_RUNS_PAGE });
    const listed = page.runs.map((r) => r.id);

    expect(listed.indexOf(b.ids[0] ?? "")).toBeLessThan(listed.indexOf(a.ids[0] ?? ""));
    expect(listed).toContain(a.ids[0]);
  });

  it.each([0, MAX_RUNS_PAGE + 1, 1.5])("refuses a page size of %s", async (limit) => {
    await expect(listRuns(db.sql, { limit })).rejects.toThrow(RangeError);
  });
});

describe("one run in full", () => {
  it("returns the run with its journal, failed attempts and task", async () => {
    const { ids } = await seed(1);
    const runId = ids[0] ?? "";
    await db.sql`
      INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, started_at,
                         finished_at, model, tokens_in, tokens_out, cost_usd)
      VALUES (${runId}, 1, 'write', 'llm', 'succeeded', '"text"'::jsonb, 1, now(), now(),
              'm', 10, 20, 0.25),
             (${runId}, 0, 'plan', 'run', 'succeeded', '{"q":1}'::jsonb, 3, now(), now(),
              null, null, null, null)`;
    await db.sql`
      INSERT INTO step_attempts (run_id, seq, failure, error, started_at, finished_at)
      VALUES (${runId}, 0, 2, '{"type":"E","message":"two"}'::jsonb, now(), now()),
             (${runId}, 0, 1, '{"type":"E","message":"one"}'::jsonb, now(), now())`;
    await db.sql`
      INSERT INTO tasks (run_id, queue, tenant_id, workflow, attempt, step_failures)
      VALUES (${runId}, 'agents', 't', 'w', 4, 0)`;

    const run = await getRunDetail(db.sql, runId);

    expect(run).toMatchObject({ id: runId, status: "queued", input: {}, output: null, wait: null });
    expect(run?.steps).toEqual([
      expect.objectContaining({ seq: 0, name: "plan", kind: "run", output: { q: 1 }, model: null }),
      expect.objectContaining({
        seq: 1,
        name: "write",
        kind: "llm",
        output: "text",
        model: "m",
        tokensIn: 10,
        tokensOut: 20,
        costUsd: 0.25,
      }),
    ]);
    expect(run?.attempts.map((a) => a.failure)).toEqual([1, 2]);
    expect(run?.task).toMatchObject({ queue: "agents", attempt: 4, leaseExpiresAt: null });
    expect(Number.isNaN(Date.parse(run?.steps[0]?.startedAt ?? ""))).toBe(false);
  });

  it("shows what a parked run waits for", async () => {
    const { ids } = await seed(1, { status: () => "waiting" });
    const runId = ids[0] ?? "";
    await db.sql`
      INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, step_name, kind, wake_at,
                         event_name, match)
      VALUES (${runId}, 0, 't', 'q', 'w', 'approval', 'event', now() + interval '1 hour',
              'approved', '{}'::jsonb)`;

    expect((await getRunDetail(db.sql, runId))?.wait).toMatchObject({
      kind: "event",
      eventName: "approved",
    });
  });

  it("returns nothing for an unknown run", async () => {
    expect(await getRunDetail(db.sql, randomUUID())).toBeUndefined();
  });
});

describe("run listing indexes", () => {
  it("keep a run's status changes HOT updates", async () => {
    const { ids } = await seed(1);
    const runId = ids[0] ?? "";
    const stats = async () => {
      await db.sql`SELECT pg_stat_force_next_flush()`;
      const [row] = await db.sql<{ updates: number; hot: number }[]>`
        SELECT n_tup_upd::int AS updates, n_tup_hot_upd::int AS hot
        FROM pg_stat_user_tables WHERE relname = 'runs'`;
      return row ?? { updates: 0, hot: 0 };
    };
    // Room on the page for new row versions, as vacuum leaves on a live table.
    await db.sql`VACUUM runs`;
    const before = await stats();

    for (const status of ["running", "sleeping", "queued", "running", "succeeded"]) {
      await db.sql`UPDATE runs SET status = ${status}, updated_at = now() WHERE id = ${runId}`;
    }
    const after = await stats();

    expect(after.updates - before.updates).toBe(5);
    expect(after.hot - before.hot).toBe(5);
  });
});
