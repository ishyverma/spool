import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { JsonProcess } from "./processes.js";

// The same from src/ (tests) and dist/ (make targets): both are two levels below the package.
const packageRoot = new URL("../../", import.meta.url);
const ENGINE_ENTRY = fileURLToPath(new URL("../engine/dist/main.js", packageRoot));

/** A harness program, compiled: `entry` is its path under src/, such as "kill-demo/worker". */
export function programPath(entry: string): string {
  return fileURLToPath(new URL(`dist/${entry}.js`, packageRoot));
}

export interface EngineLog {
  readonly level: number;
  readonly msg: string;
  readonly url?: string;
}

export function isEngineLog(value: unknown): value is EngineLog {
  return typeof value === "object" && value !== null && "level" in value && "msg" in value;
}

export interface RunningEngine {
  readonly url: string;
  readonly apiKey: string;
  readonly process: JsonProcess;
}

/** A fresh API key; engines started with the same one act as replicas of one deployment. */
export function newApiKey(): string {
  return randomBytes(24).toString("hex");
}

/** Starts the built engine on a free port with a fresh API key, and waits until it listens. */
export async function startEngine(
  databaseUrl: string,
  env: Readonly<Record<string, string>> = {},
  apiKey = newApiKey(),
): Promise<RunningEngine> {
  const process = new JsonProcess(ENGINE_ENTRY, {
    DATABASE_URL: databaseUrl,
    SPOOL_API_KEY: apiKey,
    SPOOL_PORT: "0",
    ...env,
  });
  const listening = await process.waitForLine(
    (line): line is EngineLog & { url: string } =>
      isEngineLog(line) && line.msg === "listening" && typeof line.url === "string",
    "the engine to listen",
  );
  return { url: listening.url, apiKey, process };
}

/** Lines the engine logged at error level or above: engine faults, never expected. */
export function engineErrors(engine: { readonly process: JsonProcess }): EngineLog[] {
  return engine.process.lines.filter(
    (line): line is EngineLog => isEngineLog(line) && line.level >= 50,
  );
}

/** Where to send API calls: an engine, or a proxy in front of several, and their key. */
export interface Endpoint {
  readonly url: string;
  readonly apiKey: string;
}

/** Triggers a run over plain HTTP/1.1 JSON, as any client would, and returns its id. */
export async function triggerRun(
  engine: Endpoint,
  workflow: string,
  input: unknown,
  idempotencyKey = `chaos-${randomUUID()}`,
): Promise<string> {
  const response = await fetch(`${engine.url}/spool.v1.RunService/TriggerRun`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${engine.apiKey}` },
    body: JSON.stringify({ tenantId: "chaos", workflow, input, idempotencyKey }),
  });
  if (!response.ok) {
    throw new Error(`trigger failed: HTTP ${String(response.status)} ${await response.text()}`);
  }
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("runId" in body) ||
    typeof body.runId !== "string"
  ) {
    throw new Error("trigger returned no run id");
  }
  return body.runId;
}
