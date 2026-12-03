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

const bench = workflow(BENCH_WORKFLOW, async (ctx, input: { steps: number; stepMs?: number }) => {
  for (let i = 0; i < input.steps; i++) {
    await ctx.step(`s${String(i)}`, async () => {
      // Optional simulated work (agent-realistic scenarios); 0 for overhead benchmarks.
      if (input.stepMs !== undefined && input.stepMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, input.stepMs));
      }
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
