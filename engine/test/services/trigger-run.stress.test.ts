import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflictError } from "../../src/domain/errors.js";
import { jsonProblem, type JsonValue } from "../../src/domain/json.js";
import { triggerRun, type TriggerRunCommand } from "../../src/services/trigger-run.js";
import { retryOnConnectionLoss, startBackendKiller, victimPool } from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

function command(tenantId: string, overrides: Partial<TriggerRunCommand> = {}): TriggerRunCommand {
  return {
    tenantId,
    workflow: "w",
    queue: "default",
    input: { n: 1 },
    idempotencyKey: undefined,
    ...overrides,
  };
}

async function counts(tenantId: string) {
  const [row] = await db.sql<{ runs: number; tasks: number; keys: number }[]>`
    SELECT (SELECT count(*) FROM runs WHERE tenant_id = ${tenantId})::int AS runs,
           (SELECT count(*) FROM tasks WHERE tenant_id = ${tenantId})::int AS tasks,
           (SELECT count(*) FROM idempotency_keys WHERE tenant_id = ${tenantId})::int AS keys`;
  return row;
}

/** Storable JSON: the API rejects anything else before it reaches the service. */
const storableJson = fc
  .jsonValue({ maxDepth: 6 })
  .filter((value): value is JsonValue => jsonProblem(value, 256 * 1024) === undefined);

/** The same JSON value with every object's keys in reverse order. */
function reorderKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reorderKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, inner]) => [key, reorderKeys(inner)]),
  );
}

/** JSON equality as jsonb sees it: key order ignored, -0 is 0. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
}

describe("triggerRun idempotency, property-based", () => {
  it("treats any value and its key-reordered copy as the same input", async () => {
    const tenantId = `t-${randomUUID()}`;
    await fc.assert(
      fc.asyncProperty(storableJson, fc.uuid(), async (input, key) => {
        const first = await triggerRun(db.sql, command(tenantId, { input, idempotencyKey: key }));
        const again = await triggerRun(
          db.sql,
          command(tenantId, { input: reorderKeys(input), idempotencyKey: key }),
        );
        expect(again).toEqual({ runId: first.runId, created: false });
      }),
      { numRuns: 150 },
    );
  });

  it("conflicts exactly when the two inputs differ as JSON", async () => {
    const tenantId = `t-${randomUUID()}`;
    await fc.assert(
      fc.asyncProperty(storableJson, storableJson, fc.uuid(), async (a, b, key) => {
        await triggerRun(db.sql, command(tenantId, { input: a, idempotencyKey: key }));
        const second = triggerRun(db.sql, command(tenantId, { input: b, idempotencyKey: key }));

        if (canonical(a) === canonical(b))
          await expect(second).resolves.toMatchObject({ created: false });
        else await expect(second).rejects.toThrow(IdempotencyConflictError);
      }),
      { numRuns: 150 },
    );
  });

  it("stores every storable input so that it reads back equal", async () => {
    const tenantId = `t-${randomUUID()}`;
    await fc.assert(
      fc.asyncProperty(storableJson, async (input) => {
        const { runId } = await triggerRun(db.sql, command(tenantId, { input }));
        const [row] = await db.sql<
          { input: unknown }[]
        >`SELECT input FROM runs WHERE id = ${runId}`;
        expect(canonical(row?.input)).toBe(canonical(input));
      }),
      { numRuns: 200 },
    );
  });
});

describe("triggerRun while database connections are killed", () => {
  it("still creates exactly one run for 200 concurrent retried triggers with one key", async () => {
    const tenantId = `t-${randomUUID()}`;
    const pool = victimPool(db.url, 40);
    const killer = startBackendKiller(db.url, 5);

    try {
      const results = await Promise.all(
        Array.from({ length: 200 }, () =>
          retryOnConnectionLoss(() => triggerRun(pool, command(tenantId, { idempotencyKey: "k" }))),
        ),
      );

      expect(new Set(results.map((result) => result.runId)).size).toBe(1);
      // A creator whose reply was lost retries and is told the run already exists.
      expect(results.filter((result) => result.created).length).toBeLessThanOrEqual(1);
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await pool.end();
    }
    expect(await counts(tenantId)).toEqual({ runs: 1, tasks: 1, keys: 1 });
  });

  it("loses and duplicates no run when 300 keyed triggers are retried through failures", async () => {
    const tenantId = `t-${randomUUID()}`;
    const pool = victimPool(db.url, 40);
    const killer = startBackendKiller(db.url, 5);

    let results: { runId: string }[];
    try {
      results = await Promise.all(
        Array.from({ length: 300 }, (_, n) =>
          retryOnConnectionLoss(() =>
            triggerRun(pool, command(tenantId, { idempotencyKey: `k-${String(n)}`, input: { n } })),
          ),
        ),
      );
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await pool.end();
    }

    expect(new Set(results.map((result) => result.runId)).size).toBe(300);
    expect(await counts(tenantId)).toEqual({ runs: 300, tasks: 300, keys: 300 });
    const [orphans] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM idempotency_keys k
      WHERE k.tenant_id = ${tenantId}
        AND NOT EXISTS (SELECT 1 FROM runs r JOIN tasks t ON t.run_id = r.id WHERE r.id = k.run_id)`;
    expect(orphans?.count).toBe(0);
  });
});
