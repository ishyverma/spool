import { randomUUID } from "node:crypto";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startReaper } from "../../engine/src/loops/reaper.js";
import { createMetrics } from "../../engine/src/observability/metrics.js";
import { releaseExpiredLeases } from "../../engine/src/store/tasks.js";
import { transport } from "../../engine/test/support/server.js";
import { StreamWorker } from "../../engine/test/support/stream-worker.js";
import { waitFor } from "../../engine/test/support/wait.js";
import type { WorkflowContext } from "../src/context.js";
import type { Worker } from "../src/worker.js";
import { NonRetryableError } from "../src/errors.js";
import { workflow } from "../src/workflow.js";
import {
  createTestDatabase,
  journal,
  memoryLogger,
  runStatus,
  TestEngine,
  type TestDatabase,
} from "./support/engine.js";

let db: TestDatabase;
let engine: TestEngine;
const workers: Worker[] = [];
const streams: StreamWorker[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  engine = await TestEngine.start(db);
});

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
  await Promise.all(streams.splice(0).map((s) => s.disconnect()));
});

afterAll(async () => {
  await engine.stop();
  await db.drop();
});

function start(engineUnderTest: TestEngine, options: Parameters<TestEngine["worker"]>[0]) {
  const worker = engineUnderTest.worker(options);
  workers.push(worker);
  return worker;
}

async function waitForStatus(runId: string, status: string, timeoutMs?: number) {
  await waitFor(
    async () => (await runStatus(db, runId)).status === status,
    `run ${runId} to be ${status}`,
    timeoutMs,
  );
}

async function leaseOf(runId: string) {
  const [row] = await db.sql<{ owner: string | null; attempt: number }[]>`
    SELECT lease_owner AS owner, attempt FROM tasks WHERE run_id = ${runId}`;
  return row;
}

/** Takes the run away from its holder: the lease expires and the reaper requeues it. */
async function expireAndReap(runId: string): Promise<void> {
  await db.sql`
    UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
  await releaseExpiredLeases(db.sql, 1000);
}

/**
 * Leaves a run with recorded steps and no lease, as a worker that crashed after them would:
 * a raw stream claims it, reports the steps, and the lease is then expired and reaped.
 */
async function crashAfter(
  workflowName: string,
  queue: string,
  steps: { name: string; output: unknown }[],
): Promise<string> {
  const runId = await engine.trigger(workflowName, queue, { topic: "durable" });
  const stream = new StreamWorker(transport(engine.url), {
    workerId: "crashed-worker",
    queue,
    pull: 1,
    workflows: [workflowName],
  });
  streams.push(stream);
  const task = await stream.next("task");
  for (const [seq, step] of steps.entries()) {
    const reply = await stream.report({
      taskId: task.taskId,
      attempt: task.attempt,
      seq,
      name: step.name,
      output: step.output as never,
    });
    expect(reply.case).toBe("ack");
  }
  await stream.disconnect();
  await expireAndReap(runId);
  return runId;
}

describe("Worker", () => {
  it("completes runs end to end, never running more at once than its concurrency", async () => {
    const queue = `q-${randomUUID()}`;
    let running = 0;
    let mostAtOnce = 0;
    const research = workflow("research", async (ctx, input: { topic: string }) => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      try {
        const plan = await ctx.step("plan", () => ({ queries: [`${input.topic}-q`] }));
        const notes = await ctx.step("search", async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return plan.queries.map((q) => `notes on ${q}`);
        });
        return await ctx.step("write", () => ({ report: notes.join(", ") }));
      } finally {
        running -= 1;
      }
    });
    const runIds = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        engine.trigger("research", queue, { topic: `t${String(i)}` }),
      ),
    );

    start(engine, { workflows: [research], queue, concurrency: 3 });

    for (const [i, runId] of runIds.entries()) {
      await waitForStatus(runId, "succeeded");
      expect((await runStatus(db, runId)).output).toEqual({
        report: `notes on t${String(i)}-q`,
      });
      expect((await journal(db, runId)).map((s) => s.name)).toEqual(["plan", "search", "write"]);
    }
    expect(mostAtOnce).toBeGreaterThan(1);
    expect(mostAtOnce).toBeLessThanOrEqual(3);
  });

  it("replays a reclaimed run: recorded steps return their stored output without running", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await crashAfter("replayed", queue, [
      { name: "plan", output: { queries: ["stored"] } },
      { name: "search", output: ["stored notes"] },
    ]);
    const plan = vi.fn(() => ({ queries: ["fresh"] }));
    const search = vi.fn(() => ["fresh notes"]);
    const write = vi.fn((notes: string[]) => ({ report: notes.join() }));
    const replayed = workflow("replayed", async (ctx) => {
      await ctx.step("plan", plan);
      const notes = await ctx.step("search", search);
      return ctx.step("write", () => write(notes));
    });

    start(engine, { workflows: [replayed], queue });
    await waitForStatus(runId, "succeeded");

    expect(plan).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(["stored notes"]);
    expect((await runStatus(db, runId)).output).toEqual({ report: "stored notes" });
    expect(await journal(db, runId)).toEqual([
      { seq: 0, name: "plan", output: { queries: ["stored"] } },
      { seq: 1, name: "search", output: ["stored notes"] },
      { seq: 2, name: "write", output: { report: "stored notes" } },
    ]);
  });

  it("stops a run loudly when a recorded step was renamed, running and recording nothing", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await crashAfter("renamed", queue, [{ name: "plan", output: 1 }]);
    const renamedStep = vi.fn(() => 2);
    const logger = memoryLogger();
    const renamed = workflow("renamed", async (ctx) => {
      await ctx.step("make-plan", renamedStep);
      return "unreachable";
    });

    start(engine, { workflows: [renamed], queue, logger });
    await waitFor(
      () => logger.entries.some((e) => e.message.includes("step does not match the journal")),
      "the mismatch to be logged",
    );

    const entry = logger.entries.find((e) => e.level === "error");
    expect(entry?.fields).toMatchObject({ runId });
    expect(String(entry?.fields.err)).toContain(
      'step 0 is "make-plan" in this code but was recorded as "plan"',
    );
    expect(renamedStep).not.toHaveBeenCalled();
    expect((await runStatus(db, runId)).status).not.toBe("succeeded");
    expect(await journal(db, runId)).toHaveLength(1);
  });

  it("stops a run before its next step when a step report finds the lease lost", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("stolen", queue, {});
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const next = vi.fn(() => "never");
    const logger = memoryLogger();
    const stolen = workflow("stolen", async (ctx) => {
      await ctx.step("slow", async () => {
        entered.resolve(undefined);
        await gate.promise;
        return "late";
      });
      return ctx.step("next", next);
    });
    // One slot: with spare ones, this worker could claim the released run itself before the
    // thief does (a race that showed up under CPU load).
    start(engine, { workflows: [stolen], queue, logger, concurrency: 1 });
    await entered.promise;

    // Another worker takes the run over while the first is still inside its step.
    await expireAndReap(runId);
    const thief = new StreamWorker(transport(engine.url), {
      workerId: "thief",
      queue,
      pull: 1,
      workflows: ["stolen"],
    });
    streams.push(thief);
    expect((await thief.next("task")).attempt).toBe(2);
    gate.resolve(undefined);

    await waitFor(
      () => logger.entries.some((e) => e.fields.code === "LEASE_LOST"),
      "the lost lease to be logged",
    );
    expect(next).not.toHaveBeenCalled();
    expect(await journal(db, runId)).toEqual([]);
    expect(await leaseOf(runId)).toMatchObject({ owner: "thief", attempt: 2 });
  });

  it("drains on stop: running runs finish, nothing new is taken, then the stream closes", async () => {
    const queue = `q-${randomUUID()}`;
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const slow = workflow("drained", async (ctx) =>
      ctx.step("only", async () => {
        entered.resolve(undefined);
        await gate.promise;
        return "done";
      }),
    );
    const first = await engine.trigger("drained", queue, {});
    const worker = start(engine, { workflows: [slow], queue, concurrency: 1 });
    await entered.promise;

    const stopped = worker.stop();
    const second = await engine.trigger("drained", queue, {});
    let isStopped = false;
    void stopped.then(() => (isStopped = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isStopped).toBe(false);
    gate.resolve(undefined);
    await stopped;

    expect((await runStatus(db, first)).status).toBe("succeeded");
    expect(await leaseOf(second)).toMatchObject({ owner: null });
    expect(worker.activeRuns).toBe(0);
  });

  it("abandons runs that outlast the drain timeout, stopping them at their signal", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("stuck", queue, {});
    const entered = Promise.withResolvers<undefined>();
    let sawAbort = false;
    const stuck = workflow("stuck", async (ctx: WorkflowContext) =>
      ctx.step("forever", async () => {
        entered.resolve(undefined);
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            sawAbort = true;
            resolve();
          });
        });
        return "aborted";
      }),
    );
    const worker = start(engine, { workflows: [stuck], queue, drainTimeoutMs: 100 });
    await entered.promise;

    await worker.stop();

    expect(sawAbort).toBe(true);
    expect(await journal(db, runId)).toEqual([]);
    // The lease is left to expire, so the run is retried elsewhere.
    expect(await leaseOf(runId)).toMatchObject({ owner: worker.workerId, attempt: 1 });
  });

  it("carries a run through an engine restart: the step in flight is reported on the new stream", async () => {
    const restartable = await TestEngine.start(db);
    try {
      const queue = `q-${randomUUID()}`;
      const runId = await restartable.trigger("restarted", queue, {});
      const gate = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const calls = { before: 0, after: 0 };
      const restarted = workflow("restarted", async (ctx) => {
        await ctx.step("before", async () => {
          calls.before += 1;
          entered.resolve(undefined);
          await gate.promise;
          return 1;
        });
        return ctx.step("after", () => (calls.after += 1));
      });
      const logger = memoryLogger();
      start(restartable, { workflows: [restarted], queue, logger });
      await entered.promise;

      await restartable.restart();
      gate.resolve(undefined);

      await waitForStatus(runId, "succeeded");
      expect(calls).toEqual({ before: 1, after: 1 });
      expect((await journal(db, runId)).map((s) => s.name)).toEqual(["before", "after"]);
      // The worker saw the stream end and reconnected rather than giving up the run.
      expect(logger.entries.filter((e) => e.message === "connected to the engine")).toHaveLength(2);
    } finally {
      await Promise.all(workers.splice(0).map((w) => w.stop()));
      await restartable.stop();
    }
  });
});

describe("Worker when steps fail", () => {
  async function attemptsOf(runId: string) {
    return db.sql<{ seq: number; failure: number; error: { name: string; type: string } }[]>`
      SELECT seq, failure, error FROM step_attempts WHERE run_id = ${runId} ORDER BY seq, failure`;
  }

  /** The error a run failed with, once it has failed. */
  async function failedRun(runId: string) {
    await waitForStatus(runId, "failed");
    const [row] = await db.sql<{ error: Record<string, unknown> }[]>`
      SELECT error FROM runs WHERE id = ${runId}`;
    return row?.error;
  }

  it("retries a flaky step until it succeeds, without re-running the steps before it", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("flaky", queue, {});
    const calls = { first: 0, flaky: 0 };
    const attempts: number[] = [];
    const flaky = workflow("flaky", async (ctx) => {
      attempts.push(ctx.attempt);
      await ctx.step("first", () => (calls.first += 1));
      return ctx.step("call-model", () => {
        calls.flaky += 1;
        if (calls.flaky < 3) throw new Error(`rate limited (${String(calls.flaky)})`);
        return "answer";
      });
    });

    start(engine, { workflows: [flaky], queue });
    await waitForStatus(runId, "succeeded");

    expect(calls).toEqual({ first: 1, flaky: 3 });
    expect(attempts).toEqual([1, 2, 3]);
    expect((await runStatus(db, runId)).output).toBe("answer");
    expect(await attemptsOf(runId)).toEqual([
      {
        seq: 1,
        failure: 1,
        error: { name: "call-model", type: "Error", message: "rate limited (1)" },
      },
      {
        seq: 1,
        failure: 2,
        error: { name: "call-model", type: "Error", message: "rate limited (2)" },
      },
    ]);
  });

  it("fails the run once a step has used its attempts", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("hopeless", queue, {});
    let calls = 0;
    const hopeless = workflow("hopeless", async (ctx) =>
      ctx.step(
        "always-down",
        () => {
          calls += 1;
          throw new Error("503");
        },
        { maxAttempts: 4 },
      ),
    );

    start(engine, { workflows: [hopeless], queue });

    expect(await failedRun(runId)).toEqual({
      reason: "attempts_exhausted",
      step: { seq: 0, name: "always-down" },
      attempts: 4,
      error: { type: "Error", message: "503" },
    });
    expect(calls).toBe(4);
    expect(await leaseOf(runId)).toBeUndefined();
  });

  it("fails the run at once on a NonRetryableError", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("invalid", queue, {});
    let calls = 0;
    const invalid = workflow("invalid", async (ctx) =>
      ctx.step("validate", () => {
        calls += 1;
        throw new NonRetryableError("the topic is empty");
      }),
    );

    start(engine, { workflows: [invalid], queue });

    expect(await failedRun(runId)).toMatchObject({ reason: "non_retryable", attempts: 1 });
    expect(calls).toBe(1);
  });

  it("retries and bounds an error thrown outside any step like a failure of the next step", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("buggy", queue, {});
    let first = 0;
    const buggy = workflow("buggy", async (ctx) => {
      await ctx.step("first", () => (first += 1));
      throw new TypeError("cannot read properties of undefined");
    });

    start(engine, { workflows: [buggy], queue });

    expect(await failedRun(runId)).toEqual({
      reason: "attempts_exhausted",
      step: { seq: 1, name: "(outside a step)" },
      attempts: 3,
      error: { type: "TypeError", message: "cannot read properties of undefined" },
    });
    expect(first).toBe(1);
  });
});

describe("ctx.idempotencyKey against an API that deduplicates", () => {
  /** A payment API that applies each idempotency key once, as Stripe does. */
  function paymentApi() {
    const calls: string[] = [];
    const applied = new Map<string, number>();
    return {
      calls,
      applied,
      charge(key: string, cents: number): string {
        calls.push(key);
        if (!applied.has(key)) applied.set(key, cents);
        return `charge-${key}`;
      },
    };
  }

  it("charges once when the step fails after the charge and runs again", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("pay", queue, {});
    const api = paymentApi();
    let tries = 0;
    const pay = workflow("pay", async (ctx) =>
      ctx.step("charge", () => {
        const receipt = api.charge(ctx.idempotencyKey, 4200);
        tries += 1;
        // The charge went through, but the step fails before it can be recorded.
        if (tries === 1) throw new Error("timeout reading the response");
        return receipt;
      }),
    );

    start(engine, { workflows: [pay], queue });
    await waitForStatus(runId, "succeeded");

    expect(api.calls).toEqual([`${runId}:0`, `${runId}:0`]);
    expect([...api.applied]).toEqual([[`${runId}:0`, 4200]]);
    expect((await runStatus(db, runId)).output).toBe(`charge-${runId}:0`);
  });

  it("charges once when another worker takes the run over mid-step", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("pay-over", queue, {});
    const api = paymentApi();
    const gate = Promise.withResolvers<undefined>();
    const charged = Promise.withResolvers<undefined>();
    const pay = (stalls: boolean) =>
      workflow("pay-over", async (ctx) => {
        await ctx.step("plan", () => "plan");
        return ctx.step("charge", async () => {
          const receipt = api.charge(ctx.idempotencyKey, 4200);
          if (stalls) {
            charged.resolve(undefined);
            await gate.promise;
          }
          return receipt;
        });
      });
    const logger = memoryLogger();
    start(engine, { workflows: [pay(true)], queue, logger, concurrency: 1, workerId: "stalled" });
    await charged.promise;

    // The first worker stalls after charging; its lease is lost and another worker takes over.
    await expireAndReap(runId);
    start(engine, { workflows: [pay(false)], queue, concurrency: 1, workerId: "rescuer" });
    await waitForStatus(runId, "succeeded");
    gate.resolve(undefined);
    await waitFor(
      () => logger.entries.some((e) => e.fields.code === "LEASE_LOST"),
      "the stalled worker to learn it lost the run",
    );

    expect(api.calls).toEqual([`${runId}:1`, `${runId}:1`]);
    expect(api.applied.size).toBe(1);
    expect((await journal(db, runId)).map((s) => s.name)).toEqual(["plan", "charge"]);
  });
});

describe("Worker when its own run is reclaimed", () => {
  it("stops the stale attempt at once when it claims the same task again", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await engine.trigger("reclaimed", queue, {});
    const gate = Promise.withResolvers<undefined>();
    const entered = new Set<number>();
    const aborted: number[] = [];
    const reclaimed = workflow("reclaimed", async (ctx) =>
      ctx.step("slow", async () => {
        entered.add(ctx.attempt);
        await Promise.race([
          gate.promise,
          new Promise((resolve) => {
            ctx.signal.addEventListener("abort", () => {
              aborted.push(ctx.attempt);
              resolve(undefined);
            });
          }),
        ]);
        return ctx.attempt;
      }),
    );
    start(engine, { workflows: [reclaimed], queue, concurrency: 2 });
    await waitFor(() => entered.has(1), "the first attempt to start");

    await expireAndReap(runId);
    await waitFor(() => entered.has(2), "this worker to claim the run again");
    await waitFor(() => aborted.includes(1), "the stale attempt to be stopped");
    gate.resolve(undefined);

    await waitForStatus(runId, "succeeded");
    expect(aborted).toEqual([1]);
    expect(await journal(db, runId)).toEqual([{ seq: 0, name: "slow", output: 2 }]);
  });
});

describe("Worker across engine restarts", () => {
  let restartable: TestEngine;

  beforeAll(async () => {
    // A short drain, so a restart cuts a request that is stuck in the database.
    restartable = await TestEngine.start(db, { drainTimeoutMs: 200 });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.stop()));
  });

  afterAll(async () => {
    await restartable.stop();
  });

  /** Holds the run's task row locked, so a report or completion for it blocks. */
  async function lockTask(runId: string): Promise<() => Promise<void>> {
    const locked = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const transaction = db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM tasks WHERE run_id = ${runId} FOR UPDATE`;
      locked.resolve(undefined);
      await release.promise;
    });
    await locked.promise;
    return async () => {
      release.resolve(undefined);
      await transaction;
    };
  }

  async function waitForBlockedRequest(): Promise<void> {
    await waitFor(async () => {
      const [row] = await db.sql<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return (row?.waiting ?? 0) > 0;
    }, "a request to block on the task lock");
  }

  function connections(logger: ReturnType<typeof memoryLogger>): number {
    return logger.entries.filter((e) => e.message === "connected to the engine").length;
  }

  it("resends a step report whose reply was lost when the stream dropped", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await restartable.trigger("resent", queue, {});
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const calls = { first: 0, second: 0 };
    const resent = workflow("resent", async (ctx) => {
      await ctx.step("first", async () => {
        calls.first += 1;
        entered.resolve(undefined);
        await gate.promise;
        return 1;
      });
      return ctx.step("second", () => (calls.second += 1));
    });
    start(restartable, { workflows: [resent], queue });
    await entered.promise;
    const unlock = await lockTask(runId);
    gate.resolve(undefined);
    await waitForBlockedRequest();

    // The report is stuck in the engine when the stream is cut; its reply never arrives.
    await restartable.restart();
    await unlock();

    await waitForStatus(runId, "succeeded");
    expect(calls).toEqual({ first: 1, second: 1 });
    expect((await journal(db, runId)).map((s) => s.name)).toEqual(["first", "second"]);
  });

  it("reports a completion that may have applied before the stream dropped", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await restartable.trigger("completed-twice", queue, {});
    const reached = Promise.withResolvers<undefined>();
    const proceed = Promise.withResolvers<undefined>();
    const logger = memoryLogger();
    const completedTwice = workflow("completed-twice", async (ctx) => {
      await ctx.step("only", () => 1);
      reached.resolve(undefined);
      await proceed.promise;
      return "done";
    });
    start(restartable, { workflows: [completedTwice], queue, logger });
    await reached.promise;
    const unlock = await lockTask(runId);
    proceed.resolve(undefined);
    await waitForBlockedRequest();

    await restartable.restart();
    await unlock();

    // The first completion commits once the lock goes; the resent one finds the task gone.
    await waitForStatus(runId, "succeeded");
    await waitFor(
      () => logger.entries.some((e) => e.message.includes("may have been applied")),
      "the resent completion's outcome to be logged",
    );
    expect((await runStatus(db, runId)).output).toBe("done");
  });

  it("asks only for its free slots when it reconnects", async () => {
    const queue = `q-${randomUUID()}`;
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const logger = memoryLogger();
    const single = workflow("single-slot", async (ctx) =>
      ctx.step("work", async () => {
        entered.resolve(undefined);
        await gate.promise;
        return 1;
      }),
    );
    const busy = await restartable.trigger("single-slot", queue, {});
    start(restartable, { workflows: [single], queue, logger, concurrency: 1 });
    await entered.promise;

    await restartable.restart();
    const waiting = await restartable.trigger("single-slot", queue, {});
    await waitFor(() => connections(logger) === 2, "the worker to reconnect");
    // The engine polls every 10 ms in tests; a claim would have happened well within this.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await leaseOf(waiting)).toMatchObject({ owner: null });

    gate.resolve(undefined);
    await waitForStatus(busy, "succeeded");
    await waitForStatus(waiting, "succeeded");
  });

  it("takes no new work when it reconnects while draining", async () => {
    const queue = `q-${randomUUID()}`;
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const logger = memoryLogger();
    const draining = workflow("draining", async (ctx) =>
      ctx.step("work", async () => {
        entered.resolve(undefined);
        await gate.promise;
        return 1;
      }),
    );
    const busy = await restartable.trigger("draining", queue, {});
    const worker = start(restartable, { workflows: [draining], queue, logger, concurrency: 2 });
    await entered.promise;
    const stopped = worker.stop();

    await restartable.restart();
    const waiting = await restartable.trigger("draining", queue, {});
    await waitFor(() => connections(logger) === 2, "the worker to reconnect");
    await new Promise((resolve) => setTimeout(resolve, 300));
    gate.resolve(undefined);
    await stopped;

    expect((await runStatus(db, busy)).status).toBe("succeeded");
    expect(await leaseOf(waiting)).toMatchObject({ owner: null });
  });
});

describe("Worker heartbeats", () => {
  const LEASE_MS = 600;
  let short: TestEngine;
  let stopReaper: () => Promise<void>;

  beforeAll(async () => {
    short = await TestEngine.start(db, { leaseMs: LEASE_MS });
    const reaper = startReaper({
      sql: db.sql,
      intervalMs: 50,
      metrics: createMetrics(),
      logger: pino({ level: "silent" }),
    });
    stopReaper = () => reaper.stop();
  });

  afterAll(async () => {
    await stopReaper();
    await short.stop();
  });

  it("keep a run that outlasts several leases with its first worker", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await short.trigger("long", queue, {});
    const long = workflow("long", async (ctx) =>
      ctx.step("slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, LEASE_MS * 4));
        return "done";
      }),
    );
    const worker = start(short, { workflows: [long], queue });
    await waitFor(async () => (await leaseOf(runId))?.owner === worker.workerId, "the claim");
    // Would take the run if its lease ever lapsed.
    const idle = new StreamWorker(transport(short.url), {
      workerId: "idle",
      queue,
      pull: 1,
      workflows: ["long"],
    });
    streams.push(idle);

    await waitForStatus(runId, "succeeded");
    expect(idle.tasks()).toEqual([]);
  });

  it("stop a run before its next step once the engine reports its lease lost", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await short.trigger("revoked", queue, {});
    const entered = Promise.withResolvers<undefined>();
    let sawAbort = false;
    const next = vi.fn(() => "never");
    const logger = memoryLogger();
    const revoked = workflow("revoked", async (ctx) => {
      await ctx.step("first", () => 1);
      await ctx.step("waits", async () => {
        entered.resolve(undefined);
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            sawAbort = true;
            resolve();
          });
        });
        return 2;
      });
      return ctx.step("next", next);
    });
    // One slot, so the worker cannot claim the run again itself once the reaper frees it.
    start(short, { workflows: [revoked], queue, logger, concurrency: 1 });
    await entered.promise;

    // Revoked behind the worker's back; only the next heartbeat can tell it.
    await db.sql`UPDATE tasks SET lease_owner = 'someone-else' WHERE run_id = ${runId}`;

    await waitFor(() => sawAbort, "the run's signal to abort");
    await waitFor(
      () => logger.entries.some((e) => e.fields.code === "LEASE_LOST"),
      "the lost lease to be logged",
    );
    expect(next).not.toHaveBeenCalled();
    expect((await journal(db, runId)).map((s) => s.name)).toEqual(["first"]);
  });
});
