import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimTasks as claimRound,
  releaseExpiredLeases,
  type ClaimedTask,
  type ClaimRequest,
} from "../../src/store/tasks.js";
import { deleteConcurrencyLimit, setConcurrencyLimit } from "../../src/store/limits.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

/** The tasks one claim leased, for tests about what is claimed rather than whose turn. */
async function claimTasks(sql: Sql, claim: ClaimRequest): Promise<ClaimedTask[]> {
  return (await claimRound(sql, claim)).tasks;
}

interface SeedOptions {
  readonly tenant?: string;
  readonly key?: string;
  readonly workflow?: string;
  readonly priority?: number;
  /** Seconds from the database's now(); positive means not yet runnable. */
  readonly runAfterSeconds?: number;
}

/** Each test uses its own queue, so tests sharing the database cannot see each other's tasks. */
function freshQueue(): string {
  return `q-${randomUUID()}`;
}

async function seed(queue: string, count: number, options: SeedOptions = {}): Promise<string[]> {
  const rows = await db.sql<{ runId: string }[]>`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow, priority, run_after, concurrency_key)
    SELECT gen_random_uuid(), ${queue}, ${options.tenant ?? "t"}, ${options.workflow ?? "w"},
           ${options.priority ?? 0},
           now() + make_interval(secs => ${options.runAfterSeconds ?? 0}), ${options.key ?? null}
    FROM generate_series(1, ${count})
    RETURNING run_id AS "runId"`;
  return rows.map((row) => row.runId);
}

function request(queue: string, overrides: Partial<ClaimRequest> = {}): ClaimRequest {
  return { queue, workflows: ["w"], owner: "worker-1", limit: 10, leaseMs: 30_000, ...overrides };
}

async function expireLeases(queue: string): Promise<void> {
  await db.sql`
    UPDATE tasks SET lease_expires_at = now() - interval '1 second'
    WHERE queue = ${queue} AND lease_owner IS NOT NULL`;
}

describe("claimTasks", () => {
  it("leases up to the limit and increments the fencing token", async () => {
    const queue = freshQueue();
    await seed(queue, 5);

    const claimed = await claimTasks(db.sql, request(queue, { limit: 3 }));

    expect(claimed).toHaveLength(3);
    expect(claimed.every((task) => task.attempt === 1)).toBe(true);
    const leased = await db.sql`
      SELECT 1 FROM tasks
      WHERE queue = ${queue} AND lease_owner = 'worker-1'
        AND lease_expires_at BETWEEN now() + interval '29 seconds' AND now() + interval '31 seconds'`;
    expect(leased).toHaveLength(3);
  });

  it("does not claim a task that is already leased", async () => {
    const queue = freshQueue();
    await seed(queue, 2);
    await claimTasks(db.sql, request(queue, { limit: 2 }));

    await expect(claimTasks(db.sql, request(queue, { owner: "worker-2" }))).resolves.toEqual([]);
  });

  it("does not claim a task before its run_after", async () => {
    const queue = freshQueue();
    await seed(queue, 1, { runAfterSeconds: 60 });

    await expect(claimTasks(db.sql, request(queue))).resolves.toEqual([]);
  });

  it("claims only the requested queue and workflows", async () => {
    const queue = freshQueue();
    const [wanted] = await seed(queue, 1, { workflow: "wanted" });
    await seed(queue, 1, { workflow: "other" });
    await seed(freshQueue(), 1, { workflow: "wanted" });

    const claimed = await claimTasks(db.sql, request(queue, { workflows: ["wanted"] }));

    expect(claimed.map((task) => task.runId)).toEqual([wanted]);
  });

  it("claims higher priority first, then the oldest run_after", async () => {
    const queue = freshQueue();
    const [late] = await seed(queue, 1, { runAfterSeconds: -10 });
    const [early] = await seed(queue, 1, { runAfterSeconds: -20 });
    const [urgent] = await seed(queue, 1, { priority: 5, runAfterSeconds: -1 });

    const claimed = await claimTasks(db.sql, request(queue));

    expect(claimed.map((task) => task.runId)).toEqual([urgent, early, late]);
  });

  it("skips a task another claimer has locked instead of waiting for it", async () => {
    const queue = freshQueue();
    const [locked, free] = await seed(queue, 2);
    // Fails the claim if it waits on the lock, instead of hanging the test.
    const impatient = postgres(db.url, { max: 1, connection: { lock_timeout: 1000 } });
    try {
      await db.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM tasks WHERE run_id = ${locked ?? ""} FOR UPDATE`;

        const claimed = await claimTasks(impatient, request(queue));

        expect(claimed.map((task) => task.runId)).toEqual([free]);
      });
    } finally {
      await impatient.end();
    }
  });

  it.each([
    ["a zero limit", { limit: 0 }],
    ["a limit above the batch cap", { limit: 1001 }],
    ["a fractional limit", { limit: 1.5 }],
    ["a zero lease", { leaseMs: 0 }],
    ["no workflows", { workflows: [] }],
    ["an empty owner", { owner: "" }],
  ])("rejects %s", async (_case, overrides) => {
    await expect(claimTasks(db.sql, request(freshQueue(), overrides))).rejects.toThrow(RangeError);
  });
});

describe("claimTasks across tenants", () => {
  /** Tenants of the tasks a claim leased, in the order the claim returned them. */
  const tenantsOf = (tasks: readonly ClaimedTask[]) => tasks.map((task) => task.tenantId);

  it("gives every tenant with work a turn, however deep one tenant's backlog", async () => {
    const queue = freshQueue();
    // First in tenant order and oldest, so it would fill the claim if it were allowed to.
    await seed(queue, 500, { tenant: "a-noisy", runAfterSeconds: -60 });
    for (const tenant of ["b", "c", "d"]) await seed(queue, 1, { tenant });

    const { tasks } = await claimRound(db.sql, request(queue, { limit: 4 }));

    expect(tenantsOf(tasks).toSorted()).toEqual(["a-noisy", "b", "c", "d"]);
  });

  it("takes turns: each tenant's first task before any tenant's second", async () => {
    const queue = freshQueue();
    await seed(queue, 3, { tenant: "a" });
    await seed(queue, 3, { tenant: "b" });
    await seed(queue, 1, { tenant: "c" });

    const { tasks } = await claimRound(db.sql, request(queue, { limit: 7 }));

    expect(tenantsOf(tasks)).toEqual(["a", "b", "c", "a", "b", "a", "b"]);
  });

  it("gives a lone tenant the whole claim", async () => {
    const queue = freshQueue();
    await seed(queue, 20, { tenant: "only" });

    const { tasks } = await claimRound(db.sql, request(queue, { limit: 10 }));

    expect(tasks).toHaveLength(10);
  });

  it("starts after the tenant served last and wraps around to the start", async () => {
    const queue = freshQueue();
    for (const tenant of ["a", "b", "c", "d"]) await seed(queue, 5, { tenant });

    const first = await claimRound(db.sql, request(queue, { limit: 2 }));
    const second = await claimRound(db.sql, request(queue, { limit: 2, after: first.lastTenant }));
    const third = await claimRound(db.sql, request(queue, { limit: 3, after: second.lastTenant }));

    expect(tenantsOf(first.tasks)).toEqual(["a", "b"]);
    expect(first).toMatchObject({ lastTenant: "b", sawEveryTenant: false });
    expect(tenantsOf(second.tasks)).toEqual(["c", "d"]);
    expect(tenantsOf(third.tasks)).toEqual(["a", "b", "c"]);
    expect(third.lastTenant).toBe("c");
  });

  it("says when it saw every tenant with work, so an empty claim means there is none", async () => {
    const queue = freshQueue();
    await seed(queue, 1, { tenant: "a" });
    await seed(queue, 1, { tenant: "b", runAfterSeconds: 60 });

    const claim = await claimRound(db.sql, request(queue, { limit: 5, after: "a" }));

    expect(tenantsOf(claim.tasks)).toEqual(["a"]);
    expect(claim.sawEveryTenant).toBe(true);
    const empty = await claimRound(db.sql, request(queue, { limit: 5 }));
    expect(empty).toMatchObject({ tasks: [], sawEveryTenant: true });
  });

  it("with a claim of one, says it saw every tenant when the only one has nothing runnable", async () => {
    const queue = freshQueue();
    await seed(queue, 1, { tenant: "backing-off", runAfterSeconds: 60 });

    const claim = await claimRound(db.sql, request(queue, { limit: 1 }));

    expect(claim).toEqual({ tasks: [], lastTenant: "backing-off", sawEveryTenant: true });
  });

  it("keeps the position when there is nothing to claim", async () => {
    const claim = await claimRound(db.sql, request(freshQueue(), { after: "m" }));

    expect(claim).toEqual({ tasks: [], lastTenant: "m", sawEveryTenant: true });
  });
});

describe("claimTasks with concurrency limits", () => {
  /** Keys are global: each test uses its own. */
  const freshKey = () => `k-${randomUUID()}`;

  async function leasedWith(key: string): Promise<number> {
    const [row] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM tasks
      WHERE concurrency_key = ${key} AND lease_owner IS NOT NULL`;
    return row?.count ?? 0;
  }

  it("never leases more runs of a key than its limit, and leases the rest as usual", async () => {
    const queue = freshQueue();
    const key = freshKey();
    await setConcurrencyLimit(db.sql, key, 2);
    await seed(queue, 5, { key });
    await seed(queue, 3);

    const claimed = await claimTasks(db.sql, request(queue, { limit: 10 }));

    expect(claimed).toHaveLength(5);
    expect(await leasedWith(key)).toBe(2);
  });

  it("leases nothing more of a full key until one of its leases ends", async () => {
    const queue = freshQueue();
    const key = freshKey();
    await setConcurrencyLimit(db.sql, key, 2);
    await seed(queue, 5, { key });
    await claimTasks(db.sql, request(queue, { limit: 10 }));

    await expect(claimTasks(db.sql, request(queue, { owner: "worker-2" }))).resolves.toEqual([]);

    await db.sql`
      DELETE FROM tasks WHERE id = (
        SELECT min(id) FROM tasks WHERE concurrency_key = ${key} AND lease_owner IS NOT NULL)`;
    expect(await claimTasks(db.sql, request(queue, { owner: "worker-2" }))).toHaveLength(1);
    expect(await leasedWith(key)).toBe(2);
  });

  it("does not limit a key without a limit, nor one whose limit was removed", async () => {
    const queue = freshQueue();
    const key = freshKey();
    await seed(queue, 4, { key });
    await setConcurrencyLimit(db.sql, key, 1);
    expect(await deleteConcurrencyLimit(db.sql, key)).toBe(true);
    expect(await deleteConcurrencyLimit(db.sql, key)).toBe(false);

    expect(await claimTasks(db.sql, request(queue, { limit: 10 }))).toHaveLength(4);
  });

  it("applies a raised limit to the next claim", async () => {
    const queue = freshQueue();
    const key = freshKey();
    await setConcurrencyLimit(db.sql, key, 1);
    await seed(queue, 4, { key });
    await claimTasks(db.sql, request(queue, { limit: 10 }));

    await setConcurrencyLimit(db.sql, key, 3);

    expect(await claimTasks(db.sql, request(queue, { limit: 10 }))).toHaveLength(2);
  });

  it("does not let a tenant held at its limit hold up the others", async () => {
    const queue = freshQueue();
    const key = freshKey();
    await setConcurrencyLimit(db.sql, key, 1);
    // First in tenant order, oldest, and its key full after one run.
    await seed(queue, 200, { tenant: "a-limited", key, runAfterSeconds: -60 });
    for (const tenant of ["b", "c", "d"]) await seed(queue, 1, { tenant });

    const { tasks } = await claimRound(db.sql, request(queue, { limit: 4 }));
    const next = await claimRound(db.sql, request(queue, { limit: 4 }));

    expect(tasks.map((task) => task.tenantId).toSorted()).toEqual(["a-limited", "b", "c", "d"]);
    expect(next.tasks).toEqual([]);
  });

  it(
    "never runs more of a key than its limit with many claimers and leases ending",
    { timeout: 120_000 },
    async () => {
      const queue = freshQueue();
      const keys = Array.from({ length: 6 }, freshKey);
      const max = 3;
      for (const key of keys) {
        await setConcurrencyLimit(db.sql, key, max);
        await seed(queue, 150, { key, tenant: `tenant-${key}` });
      }
      const pool = postgres(db.url, { max: 40 });
      let overLimit = 0;
      const done = new AbortController();
      // Watches the whole time, not just at the end: a limit broken for a moment is broken.
      const watcher = (async () => {
        while (!done.signal.aborted) {
          const [row] = await pool<{ worst: number | null }[]>`
            SELECT max(n)::int AS worst FROM (
              SELECT count(*) AS n FROM tasks
              WHERE queue = ${queue} AND lease_owner IS NOT NULL GROUP BY concurrency_key) k`;
          if ((row?.worst ?? 0) > max) overLimit += 1;
        }
      })();

      // Each claimer runs what it gets to completion (deletes the task) and claims again.
      const claimer = async (n: number) => {
        let after = "";
        for (;;) {
          const claim = await claimRound(
            pool,
            request(queue, { owner: `worker-${String(n)}`, limit: 4, after }),
          );
          after = claim.lastTenant;
          if (claim.tasks.length === 0) {
            const [left] = await pool<{ count: number }[]>`
              SELECT count(*)::int AS count FROM tasks WHERE queue = ${queue}`;
            if (left?.count === 0) return;
            continue;
          }
          await pool`DELETE FROM tasks WHERE id = ANY(${claim.tasks.map((t) => t.id)}::bigint[])`;
        }
      };
      try {
        await Promise.all(Array.from({ length: 32 }, (_, n) => claimer(n)));
      } finally {
        done.abort();
        await watcher;
        await pool.end();
      }

      expect(overLimit).toBe(0);
    },
  );
});

describe("claimTasks under contention", () => {
  it("never leases a task to two of many concurrent claimers taking turns across tenants", async () => {
    const queue = freshQueue();
    const tenants = 40;
    const taskCount = 2000;
    for (let n = 0; n < tenants; n++) {
      await seed(queue, taskCount / tenants, { tenant: `tenant-${String(n)}` });
    }
    const claimers = 32;
    const pool = postgres(db.url, { max: claimers });

    async function drain(owner: string): Promise<string[]> {
      const won: string[] = [];
      let after = "";
      for (;;) {
        const claim = await claimRound(pool, request(queue, { owner, limit: 7, after }));
        after = claim.lastTenant;
        if (claim.tasks.length === 0 && claim.sawEveryTenant) return won;
        won.push(...claim.tasks.map((task) => task.runId));
      }
    }

    try {
      const results = await Promise.all(
        Array.from({ length: claimers }, (_, n) => drain(`worker-${String(n)}`)),
      );
      const all = results.flat();

      expect(all).toHaveLength(taskCount);
      expect(new Set(all).size).toBe(taskCount);
      expect(results.filter((won) => won.length > 0).length).toBeGreaterThan(1);
      const [counts] = await db.sql`
        SELECT count(*)::int AS total, max(attempt) AS "maxAttempt"
        FROM tasks WHERE queue = ${queue}`;
      expect(counts).toEqual({ total: taskCount, maxAttempt: 1 });
    } finally {
      await pool.end();
    }
  });
});

describe("releaseExpiredLeases", () => {
  it("returns an expired task to the queue for another worker, with a higher attempt", async () => {
    const queue = freshQueue();
    await seed(queue, 1);
    const [first] = await claimTasks(db.sql, request(queue, { owner: "crashed" }));
    await expireLeases(queue);

    await releaseExpiredLeases(db.sql, 100);
    const [second] = await claimTasks(db.sql, request(queue, { owner: "worker-2" }));

    expect(second?.runId).toBe(first?.runId);
    expect(second?.attempt).toBe(2);
    const [row] = await db.sql`SELECT lease_expiries FROM tasks WHERE queue = ${queue}`;
    expect(row).toEqual({ lease_expiries: 1 });
  });

  it("with a cap, leaves a task whose expiry would reach it for failExhaustedLeases", async () => {
    const queue = freshQueue();
    await seed(queue, 2);
    await claimTasks(db.sql, request(queue, { owner: "crashed", limit: 2 }));
    await expireLeases(queue);
    await db.sql`
      UPDATE tasks SET lease_expiries = 2
      WHERE id = (SELECT min(id) FROM tasks WHERE queue = ${queue})`;

    // The reaper is not scoped to a queue, so drain everything it would release.
    while ((await releaseExpiredLeases(db.sql, 1000, 3)).length > 0);

    const rows = await db.sql<{ owner: string | null; expiries: number }[]>`
      SELECT lease_owner AS owner, lease_expiries AS expiries FROM tasks
      WHERE queue = ${queue} ORDER BY id`;
    expect(rows).toEqual([
      { owner: "crashed", expiries: 2 },
      { owner: null, expiries: 1 },
    ]);
  });

  it("leaves a live lease alone", async () => {
    const queue = freshQueue();
    await seed(queue, 1);
    const [claimed] = await claimTasks(db.sql, request(queue));

    // The reaper is not scoped to a queue, so drain everything it would release.
    const released: string[] = [];
    for (let batch = await releaseExpiredLeases(db.sql, 1000); batch.length > 0;) {
      released.push(...batch);
      batch = await releaseExpiredLeases(db.sql, 1000);
    }

    expect(released).not.toContain(claimed?.id);
    const [row] = await db.sql`SELECT lease_owner FROM tasks WHERE queue = ${queue}`;
    expect(row).toEqual({ lease_owner: "worker-1" });
  });

  it("releases each expired task exactly once across concurrent reapers", async () => {
    const queue = freshQueue();
    await seed(queue, 300);
    await claimTasks(db.sql, request(queue, { limit: 300 }));
    await expireLeases(queue);
    const pool = postgres(db.url, { max: 8 });

    try {
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          while ((await releaseExpiredLeases(pool, 20)).length > 0);
        }),
      );

      const [row] = await db.sql`
        SELECT count(*) FILTER (WHERE lease_expiries = 1)::int AS once,
               count(*) FILTER (WHERE lease_owner IS NOT NULL)::int AS leased
        FROM tasks WHERE queue = ${queue}`;
      expect(row).toEqual({ once: 300, leased: 0 });
    } finally {
      await pool.end();
    }
  });
});
