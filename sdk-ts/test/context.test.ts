import { describe, expect, it, vi } from "vitest";
import {
  describe as describeError,
  RunContext,
  type RecordedStep,
  type SleepRequest,
  type WaitRequest,
  type StepFailure,
  type StepResult,
  type ThrottleRequest,
} from "../src/context.js";
import {
  LeaseLostError,
  NonRetryableError,
  RunSleepingError,
  RunThrottledError,
  RunWaitingError,
  StepFailedError,
  StepMismatchError,
} from "../src/errors.js";

function context(
  journal: RecordedStep[],
  controller = new AbortController(),
  /** What the engine answers each throttle in turn: ms until the token is due; 0 after. */
  tokenWaits: number[] = [],
) {
  const throttles: ThrottleRequest[] = [];
  const recorded: StepResult[] = [];
  const failures: StepFailure[] = [];
  const sleeps: SleepRequest[] = [];
  const waits: WaitRequest[] = [];
  const ctx = new RunContext({
    runId: "run-1",
    workflow: "w",
    attempt: 1,
    signal: controller.signal,
    journal,
    record: (step) => {
      recorded.push(step);
      return Promise.resolve();
    },
    recordFailure: (failure) => {
      failures.push(failure);
      return Promise.resolve();
    },
    recordSleep: (sleep) => {
      sleeps.push(sleep);
      return Promise.resolve();
    },
    recordWait: (wait) => {
      waits.push(wait);
      return Promise.resolve();
    },
    recordThrottle: (throttle) => {
      throttles.push(throttle);
      return Promise.resolve(tokenWaits.shift() ?? 0);
    },
    stop: (reason) => {
      controller.abort(reason);
    },
  });
  return { ctx, recorded, failures, sleeps, waits, throttles, controller };
}

describe("ctx.step", () => {
  it("runs a new step, records it at the next position and returns its output", async () => {
    const { ctx, recorded } = context([]);

    const first = await ctx.step("plan", () => ({ queries: ["a"] }));
    const second = await ctx.step("search", () => Promise.resolve("notes"));

    expect([first, second]).toEqual([{ queries: ["a"] }, "notes"]);
    expect(recorded.map(({ seq, name, output }) => ({ seq, name, output }))).toEqual([
      { seq: 0, name: "plan", output: { queries: ["a"] } },
      { seq: 1, name: "search", output: "notes" },
    ]);
  });

  it("replays recorded steps from the journal without calling them, then runs the rest", async () => {
    const { ctx, recorded } = context([
      { seq: 0, name: "plan", output: { queries: ["stored"] } },
      { seq: 1, name: "search", output: "stored notes" },
    ]);
    const plan = vi.fn(() => ({ queries: ["fresh"] }));
    const search = vi.fn(() => "fresh notes");

    const outputs = [
      await ctx.step("plan", plan),
      await ctx.step("search", search),
      await ctx.step("write", () => "report"),
    ];

    expect(outputs).toEqual([{ queries: ["stored"] }, "stored notes", "report"]);
    expect(plan).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(recorded.map((step) => [step.seq, step.name])).toEqual([[2, "write"]]);
  });

  it("fails loudly when a recorded step has a different name, without running anything", async () => {
    const { ctx, recorded } = context([{ seq: 0, name: "plan", output: 1 }]);
    const renamed = vi.fn(() => 2);

    await expect(ctx.step("make-plan", renamed)).rejects.toThrow(StepMismatchError);
    await expect(ctx.step("make-plan", renamed)).rejects.toThrow(
      'step 0 is "make-plan" in this code but was recorded as "plan"',
    );
    expect(renamed).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("stops before the next step once the lease is lost, even a recorded one", async () => {
    const controller = new AbortController();
    const { ctx, recorded } = context([{ seq: 0, name: "a", output: 1 }], controller);
    controller.abort(new LeaseLostError());
    const step = vi.fn(() => 1);

    await expect(ctx.step("a", step)).rejects.toThrow(LeaseLostError);
    await expect(ctx.step("b", step)).rejects.toThrow(LeaseLostError);
    expect(step).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("does not report a step whose lease was lost while it ran", async () => {
    const controller = new AbortController();
    const { ctx, recorded } = context([], controller);

    const running = ctx.step("slow", () => {
      controller.abort(new LeaseLostError());
      return "done";
    });

    await expect(running).rejects.toThrow(LeaseLostError);
    expect(recorded).toEqual([]);
  });

  it("records a step that threw as a failure, stops the run, and throws StepFailedError", async () => {
    const { ctx, recorded, failures, controller } = context([{ seq: 0, name: "a", output: 1 }]);
    await ctx.step("a", () => 1);
    const cause = new Error("provider down");

    const failed = ctx.step("flaky", () => {
      throw cause;
    });

    await expect(failed).rejects.toThrow(StepFailedError);
    await expect(failed).rejects.toMatchObject({ step: "flaky", retryable: true, cause });
    expect(recorded).toEqual([]);
    expect(failures).toEqual([
      {
        seq: 1,
        name: "flaky",
        error: { type: "Error", message: "provider down" },
        retryable: true,
        maxAttempts: 3,
        durationMs: expect.any(Number) as number,
      },
    ]);
    expect(controller.signal.reason).toBeInstanceOf(StepFailedError);
    // The run can no longer make progress on this attempt.
    await expect(ctx.step("next", () => 2)).rejects.toThrow(StepFailedError);
  });

  it("reports a NonRetryableError as not retryable, so the run fails at once", async () => {
    class InvalidPlan extends NonRetryableError {
      override name = "InvalidPlan";
    }
    const { ctx, failures } = context([]);

    await expect(
      ctx.step("plan", () => {
        throw new InvalidPlan("no queries");
      }),
    ).rejects.toMatchObject({ retryable: false });

    expect(failures[0]).toMatchObject({
      error: { type: "InvalidPlan", message: "no queries" },
      retryable: false,
    });
  });

  it("reports an output that cannot be stored as JSON as a failure that is not retryable", async () => {
    const { ctx, failures } = context([]);

    await expect(ctx.step("big", () => 10n)).rejects.toThrow(StepFailedError);

    expect(failures[0]).toMatchObject({
      error: {
        type: "NonRetryableError",
        message: 'the output of step "big" cannot be stored as JSON',
      },
      retryable: false,
    });
  });

  it("passes the step's maxAttempts and refuses one out of range", async () => {
    const { ctx, failures } = context([]);

    await expect(
      ctx.step("x", () => Promise.reject(new Error("e")), { maxAttempts: 7 }),
    ).rejects.toThrow(StepFailedError);
    expect(failures[0]?.maxAttempts).toBe(7);

    const fresh = context([]);
    for (const maxAttempts of [0, 101, 1.5]) {
      await expect(fresh.ctx.step("x", () => 1, { maxAttempts })).rejects.toThrow(RangeError);
    }
    expect(fresh.failures).toEqual([]);
  });

  it("does not report a step that threw because the run was already stopping", async () => {
    const controller = new AbortController();
    const { ctx, failures } = context([], controller);

    const failed = ctx.step("fetch", () => {
      controller.abort(new LeaseLostError());
      throw new Error("aborted fetch");
    });

    await expect(failed).rejects.toThrow(LeaseLostError);
    expect(failures).toEqual([]);
  });

  it("propagates an error from recording the failure, such as a lost lease", async () => {
    const run = new RunContext({
      runId: "r",
      workflow: "w",
      attempt: 1,
      signal: new AbortController().signal,
      journal: [],
      record: () => Promise.resolve(),
      recordFailure: () => Promise.reject(new LeaseLostError()),
      recordSleep: () => Promise.resolve(),
      recordWait: () => Promise.resolve(),
      recordThrottle: () => Promise.resolve(0),
      stop: () => undefined,
    });

    await expect(
      run.step("x", () => {
        throw new Error("e");
      }),
    ).rejects.toThrow(LeaseLostError);
  });

  it("rejects a step started while another is running, because positions would race", async () => {
    const { ctx } = context([]);
    const gate = Promise.withResolvers<string>();
    const first = ctx.step("a", () => gate.promise);

    await expect(ctx.step("b", () => "b")).rejects.toThrow(
      'ctx.step("b") was called while another step was running',
    );
    gate.resolve("a");
    await expect(first).resolves.toBe("a");
    await expect(ctx.step("b", () => "b")).resolves.toBe("b");
  });

  it("returns the stored JSON form on the first run, the same as a replay would", async () => {
    const { ctx, recorded } = context([]);
    const at = new Date("2026-12-02T00:00:00.000Z");

    const output = await ctx.step("when", () => ({ at, missing: undefined }));

    expect(output).toEqual({ at: "2026-12-02T00:00:00.000Z" });
    expect(recorded[0]?.output).toEqual(output);
  });

  it("does not advance when recording fails, so nothing is skipped", async () => {
    let fail = true;
    const recorded: number[] = [];
    const flaky = new RunContext({
      runId: "r",
      workflow: "w",
      attempt: 1,
      signal: new AbortController().signal,
      journal: [],
      record: (step) => {
        if (fail) return Promise.reject(new LeaseLostError());
        recorded.push(step.seq);
        return Promise.resolve();
      },
      recordFailure: () => Promise.resolve(),
      recordSleep: () => Promise.resolve(),
      recordWait: () => Promise.resolve(),
      recordThrottle: () => Promise.resolve(0),
      stop: () => undefined,
    });

    await expect(flaky.step("a", () => 1)).rejects.toThrow(LeaseLostError);
    fail = false;
    await flaky.step("a", () => 1);

    expect(recorded).toEqual([0]);
  });
});

describe("describe (what the engine keeps of an error)", () => {
  it("keeps the class and message, never the stack", () => {
    const error = new TypeError("bad input");
    expect(describeError(error)).toEqual({ type: "TypeError", message: "bad input" });
  });

  it("makes any thrown value storable and bounded", () => {
    expect(describeError("plain string")).toEqual({ type: "string", message: "plain string" });
    expect(describeError(new Error(""))).toEqual({ type: "Error", message: "(no message)" });
    expect(describeError(new Error("a\u0000b\ud800c"))).toEqual({
      type: "Error",
      message: "ab\ufffdc",
    });
    const long = describeError(new Error("x".repeat(10_000)));
    expect(long.message).toHaveLength(4096);
    // Cutting inside a surrogate pair must not leave half of it.
    const cut = describeError(new Error(`${"x".repeat(4095)}😀`));
    expect(cut.message.isWellFormed()).toBe(true);
  });
});

describe("ctx.idempotencyKey", () => {
  it("is the run id and the step's position while the step runs", async () => {
    const { ctx } = context([{ seq: 0, name: "plan", output: 1 }]);
    await ctx.step("plan", () => 1);

    const keys = [
      await ctx.step("charge", () => ctx.idempotencyKey),
      await ctx.step("email", () => ctx.idempotencyKey),
    ];

    expect(keys).toEqual(["run-1:1", "run-1:2"]);
  });

  it("is the same when the step runs again on a later attempt", async () => {
    const keys: string[] = [];
    for (const attempt of [1, 2, 3]) {
      const ctx = new RunContext({
        runId: "run-7",
        workflow: "w",
        attempt,
        signal: new AbortController().signal,
        journal: [{ seq: 0, name: "plan", output: 1 }],
        record: () => Promise.resolve(),
        recordFailure: () => Promise.resolve(),
        recordSleep: () => Promise.resolve(),
        recordWait: () => Promise.resolve(),
        recordThrottle: () => Promise.resolve(0),
        stop: () => undefined,
      });
      await ctx.step("plan", () => 1);
      await ctx.step("charge", () => keys.push(ctx.idempotencyKey)).catch(() => undefined);
    }

    expect(keys).toEqual(["run-7:1", "run-7:1", "run-7:1"]);
  });

  it("is the same after a failed try of the step", async () => {
    const { ctx } = context([]);
    const seen: string[] = [];

    await expect(
      ctx.step("charge", () => {
        seen.push(ctx.idempotencyKey);
        throw new Error("timeout after the charge went through");
      }),
    ).rejects.toThrow(StepFailedError);
    const retry = context([]);
    await retry.ctx.step("charge", () => seen.push(retry.ctx.idempotencyKey));

    expect(seen).toEqual(["run-1:0", "run-1:0"]);
  });

  it("differs between runs", async () => {
    const other = new RunContext({
      runId: "run-2",
      workflow: "w",
      attempt: 1,
      signal: new AbortController().signal,
      journal: [],
      record: () => Promise.resolve(),
      recordFailure: () => Promise.resolve(),
      recordSleep: () => Promise.resolve(),
      recordWait: () => Promise.resolve(),
      recordThrottle: () => Promise.resolve(0),
      stop: () => undefined,
    });
    const { ctx } = context([]);

    const keys = [
      await ctx.step("charge", () => ctx.idempotencyKey),
      await other.step("charge", () => other.idempotencyKey),
    ];

    expect(new Set(keys).size).toBe(2);
  });

  it("throws outside a step function, where no step is running", async () => {
    const { ctx } = context([]);

    expect(() => ctx.idempotencyKey).toThrow("only available inside a step function");
    await ctx.step("a", () => 1);
    expect(() => ctx.idempotencyKey).toThrow("only available inside a step function");
  });

  it("is still the step's key after an await inside the step", async () => {
    const { ctx } = context([]);

    const key = await ctx.step("slow", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return ctx.idempotencyKey;
    });

    expect(key).toBe("run-1:0");
  });
});

describe("ctx.sleep", () => {
  it("records a sleep at the next position, stops the run and throws RunSleepingError", async () => {
    const { ctx, sleeps, controller } = context([{ seq: 0, name: "plan", output: 1 }]);
    await ctx.step("plan", () => 1);

    const sleeping = ctx.sleep("2h");

    await expect(sleeping).rejects.toBeInstanceOf(RunSleepingError);
    expect(sleeps).toEqual([{ seq: 1, name: "(sleep)", durationMs: 7_200_000 }]);
    expect(controller.signal.reason).toBeInstanceOf(RunSleepingError);
    // Nothing more runs on this worker.
    await expect(ctx.step("after", () => 1)).rejects.toBeInstanceOf(RunSleepingError);
  });

  it("returns at once when the journal holds the sleep, then runs what follows", async () => {
    const { ctx, sleeps, recorded } = context([
      { seq: 0, name: "plan", output: 1 },
      { seq: 1, name: "(sleep)", output: null },
    ]);
    await ctx.step("plan", () => 1);

    await ctx.sleep("24h");
    await ctx.step("after", () => "done");

    expect(sleeps).toEqual([]);
    expect(recorded.map(({ seq, name }) => ({ seq, name }))).toEqual([{ seq: 2, name: "after" }]);
  });

  it("fails loudly when the journal holds a step where the code now sleeps, and the reverse", async () => {
    const stepWhereSleep = context([{ seq: 0, name: "plan", output: 1 }]);
    await expect(stepWhereSleep.ctx.sleep(10)).rejects.toBeInstanceOf(StepMismatchError);
    expect(stepWhereSleep.sleeps).toEqual([]);

    const sleepWhereStep = context([{ seq: 0, name: "(sleep)", output: null }]);
    const plan = vi.fn(() => 1);
    await expect(sleepWhereStep.ctx.step("plan", plan)).rejects.toBeInstanceOf(StepMismatchError);
    expect(plan).not.toHaveBeenCalled();
  });

  it("refuses to sleep inside a step function, which fails that step", async () => {
    const { ctx, sleeps, failures } = context([]);
    await expect(ctx.step("outer", () => ctx.sleep(10))).rejects.toBeInstanceOf(StepFailedError);
    expect(sleeps).toEqual([]);
    expect(failures[0]?.error.message).toMatch(/call it between steps, not inside one/);
  });

  it("refuses a bad duration before reporting anything", async () => {
    const { ctx, sleeps } = context([]);
    await expect(ctx.sleep(-1)).rejects.toBeInstanceOf(RangeError);
    await expect(ctx.sleep("366d")).rejects.toBeInstanceOf(RangeError);
    expect(sleeps).toEqual([]);
  });

  it("does not sleep once the lease is lost", async () => {
    const controller = new AbortController();
    const { ctx, sleeps } = context([], controller);
    controller.abort(new LeaseLostError());
    await expect(ctx.sleep(10)).rejects.toBeInstanceOf(LeaseLostError);
    expect(sleeps).toEqual([]);
  });

  it("does not advance when recording the sleep fails, so nothing is skipped", async () => {
    const controller = new AbortController();
    const ctx = new RunContext({
      runId: "run-1",
      workflow: "w",
      attempt: 1,
      signal: controller.signal,
      journal: [],
      record: () => Promise.resolve(),
      recordFailure: () => Promise.resolve(),
      recordSleep: () => Promise.reject(new LeaseLostError()),
      recordWait: () => Promise.resolve(),
      recordThrottle: () => Promise.resolve(0),
      stop: () => undefined,
    });
    await expect(ctx.sleep(10)).rejects.toBeInstanceOf(LeaseLostError);
    expect(ctx.nextSeq).toBe(0);
  });
});

describe("ctx.waitForEvent", () => {
  it("registers a wait at the next position, stops the run and throws RunWaitingError", async () => {
    const { ctx, waits, controller } = context([{ seq: 0, name: "plan", output: 1 }]);
    await ctx.step("plan", () => 1);

    const waiting = ctx.waitForEvent("approval", { runId: ctx.runId }, { timeout: "24h" });

    await expect(waiting).rejects.toBeInstanceOf(RunWaitingError);
    expect(waits).toEqual([
      {
        seq: 1,
        name: "(wait:approval)",
        eventName: "approval",
        match: { runId: "run-1" },
        timeoutMs: 86_400_000,
      },
    ]);
    expect(controller.signal.reason).toBeInstanceOf(RunWaitingError);
  });

  it("returns the recorded payload on replay, or null for a wait that timed out", async () => {
    const { ctx, waits } = context([
      { seq: 0, name: "(wait:approval)", output: { approved: true } },
      { seq: 1, name: "(wait:payment)", output: null },
    ]);

    const approval = await ctx.waitForEvent<{ approved: boolean }>(
      "approval",
      {},
      { timeout: 1000 },
    );
    const payment = await ctx.waitForEvent("payment", {}, { timeout: 1000 });

    expect(approval).toEqual({ approved: true });
    expect(payment).toBeNull();
    expect(waits).toEqual([]);
  });

  it("fails loudly when the journal holds a wait for another event", async () => {
    const { ctx, waits } = context([{ seq: 0, name: "(wait:approval)", output: {} }]);
    await expect(ctx.waitForEvent("payment", {}, { timeout: 1000 })).rejects.toBeInstanceOf(
      StepMismatchError,
    );
    expect(waits).toEqual([]);
  });

  it("refuses an empty event name, a bad timeout or a match that is not an object", async () => {
    const { ctx, waits } = context([]);
    await expect(ctx.waitForEvent("", {}, { timeout: 1000 })).rejects.toBeInstanceOf(RangeError);
    await expect(ctx.waitForEvent("e", {}, { timeout: "366d" })).rejects.toBeInstanceOf(RangeError);
    // An untyped caller (JavaScript) can pass anything; the SDK checks.
    await expect(
      ctx.waitForEvent("e", [] as unknown as Record<string, never>, { timeout: 1000 }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(waits).toEqual([]);
  });
});

describe("ctx.llm", () => {
  it("returns the call's output and reports it with the model's usage", async () => {
    const { ctx, recorded } = context([]);

    const plan = await ctx.llm("plan", () =>
      Promise.resolve({
        output: { queries: ["a"] },
        model: "claude-sonnet-5-5",
        inputTokens: 1200,
        outputTokens: 80,
      }),
    );

    expect(plan).toEqual({ queries: ["a"] });
    expect(recorded).toMatchObject([
      {
        seq: 0,
        name: "plan",
        output: { queries: ["a"] },
        llm: { model: "claude-sonnet-5-5", inputTokens: 1200, outputTokens: 80 },
      },
    ]);
  });

  it("replays a recorded call from the journal without calling the model", async () => {
    const { ctx, recorded } = context([{ seq: 0, name: "plan", output: "stored answer" }]);
    const call = vi.fn(() => ({ output: "fresh", model: "m", inputTokens: 1, outputTokens: 1 }));

    expect(await ctx.llm("plan", call)).toBe("stored answer");
    expect(call).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("offers the step's idempotency key to the call", async () => {
    const { ctx } = context([]);
    let key: string | undefined;
    await ctx.llm("plan", () => {
      key = ctx.idempotencyKey;
      return { output: 1, model: "m", inputTokens: 0, outputTokens: 0 };
    });
    expect(key).toBe("run-1:0");
  });

  it.each([
    ["no model", { output: 1, model: "", inputTokens: 1, outputTokens: 1 }],
    ["a fractional token count", { output: 1, model: "m", inputTokens: 1.5, outputTokens: 1 }],
    ["a negative token count", { output: 1, model: "m", inputTokens: 1, outputTokens: -1 }],
  ])("fails the step for good when the call returns %s", async (_case, call) => {
    const { ctx, recorded, failures } = context([]);

    await expect(ctx.llm("plan", () => call)).rejects.toBeInstanceOf(StepFailedError);

    expect(recorded).toEqual([]);
    expect(failures).toMatchObject([{ seq: 0, name: "plan", retryable: false }]);
  });

  it("reports a call that threw as a retryable failure, with no usage", async () => {
    const { ctx, recorded, failures } = context([]);

    await expect(
      ctx.llm("plan", () => Promise.reject(new Error("overloaded"))),
    ).rejects.toBeInstanceOf(StepFailedError);

    expect(recorded).toEqual([]);
    expect(failures).toMatchObject([
      { name: "plan", retryable: true, error: { message: "overloaded" } },
    ]);
  });
});

describe("a step's rate limit", () => {
  it("takes the token at its own position first, then runs the step after it", async () => {
    const { ctx, throttles, recorded } = context([]);
    let calls = 0;

    const output = await ctx.llm(
      "answer",
      () => {
        calls += 1;
        return { output: "hi", model: "m", inputTokens: 1, outputTokens: 1 };
      },
      { rateLimit: "provider" },
    );

    expect(output).toBe("hi");
    expect(calls).toBe(1);
    expect(throttles).toEqual([{ seq: 0, name: "(rate:provider)", key: "provider", cost: 1 }]);
    expect(recorded.map((step) => [step.seq, step.name])).toEqual([[1, "answer"]]);
  });

  it("stops the run without calling the step when its token is not due yet", async () => {
    const { ctx, controller, recorded } = context([], new AbortController(), [1500]);
    let calls = 0;

    const call = ctx.step(
      "search",
      () => {
        calls += 1;
        return 1;
      },
      { rateLimit: "provider" },
    );

    await expect(call).rejects.toBeInstanceOf(RunThrottledError);
    await expect(call).rejects.toMatchObject({ key: "provider", waitMs: 1500 });
    expect(calls).toBe(0);
    expect(recorded).toEqual([]);
    expect(controller.signal.reason).toBeInstanceOf(RunThrottledError);
  });

  it("replays a recorded token without taking another, then runs the step", async () => {
    const { ctx, throttles, recorded } = context([
      { seq: 0, name: "(rate:provider)", output: { key: "provider", waitMs: 800 } },
    ]);

    expect(await ctx.step("search", () => 7, { rateLimit: "provider" })).toBe(7);
    expect(throttles).toEqual([]);
    expect(recorded.map((step) => step.seq)).toEqual([1]);
  });

  it("reports a step whose rate limit was added mid-run as a mismatch", async () => {
    const { ctx } = context([{ seq: 0, name: "search", output: 1 }]);

    await expect(ctx.step("search", () => 1, { rateLimit: "provider" })).rejects.toBeInstanceOf(
      StepMismatchError,
    );
  });

  it.each([
    ["an empty key", { rateLimit: "" }],
    ["a key over 128 characters", { rateLimit: "k".repeat(129) }],
    ["bad maxAttempts with a key", { rateLimit: "provider", maxAttempts: 0 }],
  ])("rejects %s before taking a token", async (_case, options) => {
    const { ctx, throttles } = context([]);

    await expect(ctx.step("search", () => 1, options)).rejects.toBeInstanceOf(RangeError);
    expect(throttles).toEqual([]);
  });
});
