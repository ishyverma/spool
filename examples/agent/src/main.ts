import { consoleLogger, parseDuration, Worker } from "@spool/sdk";
import { researchAgent } from "./agent.js";
import { ClaudeModel, ScriptedModel, type Model } from "./model.js";
import { FilePublisher } from "./tools.js";

/**
 * Runs the research agent on a Spool engine.
 *
 *   SPOOL_URL, SPOOL_API_KEY   the engine (`make dev`)
 *   AGENT_MODEL                "scripted" (default: free, no key) or "claude"
 *   AGENT_REPORT_DIR           where approved reports are written (default ./reports)
 *   AGENT_APPROVAL_TIMEOUT     how long a report waits for review (default "24h")
 *
 * For Claude, sign in with `ant auth login` or set ANTHROPIC_API_KEY.
 */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function chooseModel(): Model {
  const choice = process.env.AGENT_MODEL ?? "scripted";
  if (choice === "claude") return new ClaudeModel();
  if (choice === "scripted") return new ScriptedModel();
  throw new Error(`AGENT_MODEL must be "scripted" or "claude", not "${choice}"`);
}

const agent = researchAgent({
  model: chooseModel(),
  publisher: new FilePublisher(process.env.AGENT_REPORT_DIR ?? "reports"),
  // Parsed at startup, so a bad value stops the worker instead of failing runs later.
  approvalTimeout: parseDuration(process.env.AGENT_APPROVAL_TIMEOUT ?? "24h"),
});

const worker = new Worker({
  url: required("SPOOL_URL"),
  apiKey: required("SPOOL_API_KEY"),
  workflows: [agent],
  logger: consoleLogger,
});
worker.start();
consoleLogger.info({ workerId: worker.workerId }, "research agent worker started");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void worker.stop().then(() => process.exit(0));
  });
}
