import { afterEach, describe, expect, it, vi } from "vitest";
import { RunContext } from "../src/context.js";

afterEach(() => {
  vi.useRealTimers();
});

function context(sent: { seq: number; text: string }[]) {
  return new RunContext({
    runId: "run-1",
    workflow: "w",
    attempt: 1,
    signal: new AbortController().signal,
    journal: [{ seq: 0, name: "done", output: 1 }],
    record: () => Promise.resolve(),
    recordFailure: () => Promise.resolve(),
    recordSleep: () => Promise.resolve(),
    recordWait: () => Promise.resolve(),
    recordThrottle: () => Promise.resolve(0),
    stop: () => undefined,
    sendTokens: (seq, text) => sent.push({ seq, text }),
  });
}

const usage = { model: "m", inputTokens: 1, outputTokens: 1 };

describe("streaming a model call's text", () => {
  it("sends tokens in batches, with the step's seq, and the rest when the call ends", async () => {
    vi.useFakeTimers();
    const sent: { seq: number; text: string }[] = [];
    const ctx = context(sent);
    await ctx.step("done", () => 1);

    const call = ctx.llm("answer", async (stream) => {
      stream.token("Hel");
      stream.token("lo");
      await vi.advanceTimersByTimeAsync(150);
      stream.token(", world");
      return { output: "Hello, world", ...usage };
    });
    await call;

    expect(sent).toEqual([
      { seq: 1, text: "Hello" },
      { seq: 1, text: ", world" },
    ]);
  });

  it("splits one large token into messages under the engine's bound", async () => {
    const sent: { seq: number; text: string }[] = [];
    const ctx = context(sent);
    const text = "✓".repeat(40_000);
    await ctx.step("done", () => 1);

    await ctx.llm("big", (stream) => {
      stream.token(text);
      return { output: 1, ...usage };
    });

    expect(sent.map((s) => s.text).join("")).toBe(text);
    for (const message of sent) expect(message.text.length).toBeLessThanOrEqual(16 * 1024);
  });

  it("sends nothing after the call ended", async () => {
    const sent: { seq: number; text: string }[] = [];
    const ctx = context(sent);
    let kept: { token(text: string): void } | undefined;

    await ctx.step("done", () => 1);
    await ctx.llm("answer", (stream) => {
      kept = stream;
      return { output: 1, ...usage };
    });
    kept?.token("late");

    expect(sent).toEqual([]);
  });
});
