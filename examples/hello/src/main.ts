import { consoleLogger, Worker } from "@spool/sdk";
import { hello } from "./hello.js";

const apiKey = process.env.SPOOL_API_KEY;
if (apiKey === undefined || apiKey === "") throw new Error("set SPOOL_API_KEY to the engine's key");

const worker = new Worker({
  url: process.env.SPOOL_URL ?? "http://127.0.0.1:7070",
  apiKey,
  workflows: [hello],
  // Show progress ("run sleeping", "run completed"), which the default logger keeps quiet.
  logger: {
    ...consoleLogger,
    info: (fields, message) => {
      const runId = "runId" in fields ? ` ${String(fields.runId)}` : "";
      console.log(`[spool] ${message}${runId}`);
    },
  },
});
worker.start();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void worker.stop().then(() => process.exit(0)));
}
