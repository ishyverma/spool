import { Worker, workflow, type Logger, type WorkflowContext } from "@spool/sdk";
import type { WorkerEvent } from "../harness/events.js";
import { recordEffect } from "../harness/ledger.js";
import { LEDGERED_WORKFLOW, sleepsAfter, stepName, type LedgeredInput } from "./ledgered.js";

/**
 * A chaos worker process: runs the ledgered workload, prints WorkerEvents on stdout, and on
 * SIGTERM drains and exits 0. Scenarios kill, pause and resume these.
 */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

const name = required("CHAOS_WORKER");
const ledgerUrl = required("CHAOS_LEDGER_URL");
const minMs = Number(required("CHAOS_STEP_MIN_MS"));
const maxMs = Number(required("CHAOS_STEP_MAX_MS"));
const emit = (event: WorkerEvent) => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};
const log =
  (level: string) =>
  (fields: object, message: string): void => {
    const code = "code" in fields && typeof fields.code === "string" ? fields.code : undefined;
    const error = "err" in fields && fields.err instanceof Error ? fields.err.message : undefined;
    emit({
      event: "log",
      worker: name,
      level,
      message,
      ...(code === undefined ? {} : { code }),
      ...(error === undefined ? {} : { error }),
    });
  };
const logger: Logger = {
  debug: () => undefined,
  info: log("info"),
  warn: log("warn"),
  error: log("error"),
};

const ledgered = workflow(LEDGERED_WORKFLOW, async (ctx, input: LedgeredInput) => {
  const { runId, attempt } = ctx;
  emit({ event: "attempt", worker: name, runId, attempt });
  let total = input.n;
  for (let i = 0; i < input.steps; i++) {
    const step = stepName(i);
    const ran = { executed: false };
    const before = total;
    total = await ctx.step(step, async () => {
      ran.executed = true;
      emit({ event: "executing", worker: name, runId, attempt, step });
      // The effect first, then the slow part: a worker killed mid-step has already had
      // its effect, which is exactly what the ledger must see only once.
      await recordEffect(ledgerUrl, ctx.idempotencyKey, { step: i, value: before + 1 });
      await pause(minMs + Math.random() * (maxMs - minMs), ctx);
      return before + 1;
    });
    if (!ran.executed) emit({ event: "replayed", worker: name, runId, attempt, step });
    // Stops the run on this worker the first time; replays pass straight through.
    if (input.sleepMs !== undefined && sleepsAfter(input, i)) await ctx.sleep(input.sleepMs);
  }
  return { total };
});

function pause(ms: number, ctx: WorkflowContext): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    ctx.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const worker = new Worker({
  url: required("SPOOL_URL"),
  apiKey: required("SPOOL_API_KEY"),
  workflows: [ledgered],
  workerId: name,
  concurrency: Number(required("CHAOS_CONCURRENCY")),
  logger,
});
worker.start();
emit({ event: "started", worker: name });

process.once("SIGTERM", () => {
  void worker.stop().then(() => {
    emit({ event: "stopped", worker: name });
    process.exit(0);
  });
});
