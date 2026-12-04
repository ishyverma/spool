import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  IdempotencyConflictError,
  InvalidArgumentError,
  OverloadedError,
  RunNotFinishedError,
  RunNotFoundError,
} from "../../src/domain/errors.js";
import { replayRun, type ReplayRunCommand } from "../../src/services/replay-run.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

/** A finished run with `steps` recorded steps, the second a model call, on its own queue. */
async function finishedRun(steps: number, status = "failed") {
  const queue = `q-${randomUUID()}`;
  const tenantId = `t-${randomUUID()}`;
  const { runId } = await triggerRun(db.sql, {
    tenantId,
    workflow: "w",
    queue,
    input: { topic: "queues" },
    idempotencyKey: undefined,
    concurrencyKey: "k",
  });
  for (let seq = 0; seq < steps; seq++) {
    const llm = seq === 1;
    await db.sql`
      INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, started_at,
                         finished_at, model, tokens_in, tokens_out, cost_usd)
      VALUES (${runId}, ${seq}, ${`s${String(seq)}`}, ${llm ? "llm" : "run"}, 'succeeded',
              ${db.sql.json({ seq })}, 2, now() - interval '1 hour', now() - interval '1 hour',
              ${llm ? "m" : null}, ${llm ? 5 : null}, ${llm ? 7 : null}, ${llm ? 0.5 : null})`;
  }
  await db.sql`DELETE FROM tasks WHERE run_id = ${runId}`;
  await db.sql`UPDATE runs SET status = ${status} WHERE id = ${runId}`;
  return { runId, queue, tenantId };
}

function command(runId: string, overrides: Partial<ReplayRunCommand> = {}): ReplayRunCommand {
  return { runId, fromSeq: 0, queue: undefined, idempotencyKey: undefined, ...overrides };
}

const journal = (runId: string) =>
  db.sql<Record<string, unknown>[]>`
    SELECT seq, name, kind, status, output, attempts, model, tokens_in, tokens_out,
           cost_usd::float8 AS cost_usd, started_at, finished_at
    FROM steps WHERE run_id = ${runId} ORDER BY seq`;

describe("replaying a run", () => {
  it("starts a new run with the steps before fromSeq copied as recorded, and leaves the original", async () => {
    const original = await finishedRun(4);
    const before = await journal(original.runId);

    const replay = await replayRun(db.sql, command(original.runId, { fromSeq: 2 }));

    expect(replay).toMatchObject({ created: true, queue: original.queue });
    expect(await journal(replay.runId)).toEqual(before.slice(0, 2));
    expect(await journal(original.runId)).toEqual(before);
    const [run] = await db.sql`
      SELECT tenant_id, workflow, status, input, concurrency_key, queue, replay_of, replay_from
      FROM runs WHERE id = ${replay.runId}`;
    expect(run).toEqual({
      tenant_id: original.tenantId,
      workflow: "w",
      status: "queued",
      input: { topic: "queues" },
      concurrency_key: "k",
      queue: original.queue,
      replay_of: original.runId,
      replay_from: 2,
    });
    const tasks =
      await db.sql`SELECT queue, concurrency_key FROM tasks WHERE run_id = ${replay.runId}`;
    expect(tasks).toEqual([{ queue: original.queue, concurrency_key: "k" }]);
    const [source] = await db.sql`SELECT status FROM runs WHERE id = ${original.runId}`;
    expect(source).toEqual({ status: "failed" });
  });

  it.each(["succeeded", "cancelled"])("replays a %s run too", async (status) => {
    const original = await finishedRun(1, status);
    expect((await replayRun(db.sql, command(original.runId))).created).toBe(true);
  });

  it("replays from the start or from after the last step, and not past it", async () => {
    const original = await finishedRun(3);

    const whole = await replayRun(db.sql, command(original.runId, { fromSeq: 0 }));
    const end = await replayRun(db.sql, command(original.runId, { fromSeq: 3 }));

    expect(await journal(whole.runId)).toEqual([]);
    expect(await journal(end.runId)).toHaveLength(3);
    await expect(replayRun(db.sql, command(original.runId, { fromSeq: 4 }))).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
  });

  it("refuses a run still in progress and an unknown run", async () => {
    const { runId } = await triggerRun(db.sql, {
      tenantId: "t",
      workflow: "w",
      queue: `q-${randomUUID()}`,
      input: {},
      idempotencyKey: undefined,
    });

    await expect(replayRun(db.sql, command(runId))).rejects.toBeInstanceOf(RunNotFinishedError);
    await expect(replayRun(db.sql, command(randomUUID()))).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it("uses the queue asked for, and the default queue for a run from before runs kept theirs", async () => {
    const original = await finishedRun(1);
    const moved = await replayRun(db.sql, command(original.runId, { queue: "elsewhere" }));
    await db.sql`UPDATE runs SET queue = NULL WHERE id = ${original.runId}`;
    const old = await replayRun(db.sql, command(original.runId));

    expect(moved.queue).toBe("elsewhere");
    expect(old.queue).toBe("default");
  });

  it("creates nothing when admission sheds the tenant", async () => {
    const original = await finishedRun(1);
    const [{ count: before } = { count: 0 }] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM runs WHERE replay_of = ${original.runId}`;

    await expect(
      replayRun(db.sql, command(original.runId), () => {
        throw new OverloadedError(1);
      }),
    ).rejects.toBeInstanceOf(OverloadedError);

    const [{ count: after } = { count: 0 }] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM runs WHERE replay_of = ${original.runId}`;
    expect(after).toBe(before);
  });
});

describe("replay idempotency", () => {
  it("makes 20 concurrent replays with one key create one run", async () => {
    const original = await finishedRun(2);
    const key = `replay-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        replayRun(db.sql, command(original.runId, { fromSeq: 1, idempotencyKey: key })),
      ),
    );

    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const [row] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM runs WHERE replay_of = ${original.runId}`;
    expect(row?.count).toBe(1);
  });

  it("refuses a key reused for a different replay", async () => {
    const original = await finishedRun(2);
    const key = `replay-${randomUUID()}`;
    await replayRun(db.sql, command(original.runId, { fromSeq: 1, idempotencyKey: key }));

    await expect(
      replayRun(db.sql, command(original.runId, { fromSeq: 0, idempotencyKey: key })),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });
});
