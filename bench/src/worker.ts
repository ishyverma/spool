import { Worker, workflow, type Logger } from "@spool/sdk";
import { BENCH_WORKFLOW } from "./workload.js";

/**
 * A benchmark worker process: the real SDK running no-op steps, so what is measured is
 * Spool's overhead (claim, dispatch, journal, ack), not the work. Prints `{"event":"ready"}`
 * once connected and drains on SIGTERM.
 */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

const emit = (line: object) => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

let ready = false;
const logger: Logger = {
  debug: () => undefined,
  info: (_fields, message) => {
    if (!ready && message === "connected to the engine") {
      ready = true;
      emit({ event: "ready" });
    }
  },
  warn: (fields, message) => {
    emit({ event: "log", level: "warn", message, fields });
  },
  error: (fields, message) => {
    emit({ event: "log", level: "error", message, fields });
  },
};

interface BenchInput {
  readonly steps: number;
  /** Simulated work per step; 0 for overhead benchmarks. */
  readonly stepMs?: number;
  /** With it, each step's work is uniform in [stepMs, stepMaxMs], like LLM calls (agent-realistic). */
  readonly stepMaxMs?: number;
}

function workMs(input: BenchInput): number {
  const min = input.stepMs ?? 0;
  const max = input.stepMaxMs ?? min;
  return max > min ? min + Math.random() * (max - min) : min;
}

const bench = workflow(BENCH_WORKFLOW, async (ctx, input: BenchInput) => {
  for (let i = 0; i < input.steps; i++) {
    await ctx.step(`s${String(i)}`, async () => {
      const ms = workMs(input);
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
      return i;
    });
  }
  return input.steps;
});

const worker = new Worker({
  url: required("SPOOL_URL"),
  apiKey: required("SPOOL_API_KEY"),
  workflows: [bench],
  concurrency: Number(required("BENCH_CONCURRENCY")),
  logger,
});
worker.start();

process.once("SIGTERM", () => {
  void worker.stop().then(() => process.exit(0));
});
