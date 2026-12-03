import { Worker, type Logger } from "@spool/sdk";
import type { WorkerEvent } from "../harness/events.js";
import { reportWorkflow } from "./workflow.js";

/**
 * One demo worker process. Configured by environment, prints WorkerEvents on stdout, and
 * on SIGTERM drains and exits 0. The driver kills one of these with SIGKILL.
 */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

const name = required("DEMO_WORKER");
const emit = (event: WorkerEvent) => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};
const log =
  (level: string) =>
  (_fields: object, message: string): void => {
    emit({ event: "log", worker: name, level, message });
  };
const logger: Logger = {
  debug: () => undefined,
  info: log("info"),
  warn: log("warn"),
  error: log("error"),
};

const worker = new Worker({
  url: required("SPOOL_URL"),
  apiKey: required("SPOOL_API_KEY"),
  workflows: [
    reportWorkflow({
      worker: name,
      stepMs: Number(required("DEMO_STEP_MS")),
      apiUrl: required("DEMO_API_URL"),
      emit,
    }),
  ],
  workerId: name,
  concurrency: 1,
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
