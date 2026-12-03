import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TransactionConflictError } from "../../src/domain/errors.js";
import { withTransaction } from "../../src/store/transaction.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

describe("withTransaction", () => {
  it("reports a deadlock as a retryable conflict, not an internal error", async () => {
    const queue = `q-${randomUUID()}`;
    const [a, b] = await db.sql<{ id: string }[]>`
      INSERT INTO tasks (run_id, queue, tenant_id, workflow)
      SELECT gen_random_uuid(), ${queue}, 't', 'w' FROM generate_series(1, 2)
      RETURNING id::text AS id`;
    if (a === undefined || b === undefined) throw new Error("two tasks expected");
    const bothHoldOne = Promise.withResolvers<undefined>();
    let holding = 0;
    const lockInOrder = (first: string, second: string) =>
      withTransaction(db.sql, async (tx) => {
        await tx`SELECT 1 FROM tasks WHERE id = ${first}::bigint FOR UPDATE`;
        holding += 1;
        if (holding === 2) bothHoldOne.resolve(undefined);
        await bothHoldOne.promise;
        // Each now wants the row the other holds: Postgres aborts one of them.
        await tx`SELECT 1 FROM tasks WHERE id = ${second}::bigint FOR UPDATE`;
      });

    const outcomes = await Promise.allSettled([lockInOrder(a.id, b.id), lockInOrder(b.id, a.id)]);

    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(rejected).toHaveLength(1);
    const [failure] = rejected;
    expect(failure?.status === "rejected" ? failure.reason : undefined).toBeInstanceOf(
      TransactionConflictError,
    );
  });
});
