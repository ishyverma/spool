import { z } from "zod";
import { runDetailSchema, runSummary, type RunStatus } from "./schema";

export { RUN_STATUSES, runDetailSchema } from "./schema";
export type { RunDetail, RunStatus, RunStep, RunSummary, StepAttempt } from "./schema";

/**
 * The dashboard's client for the engine's RunService, over HTTP/1.1 JSON: the same calls
 * curl makes. Used only on the server: it carries the API key, which never reaches the
 * browser. Every reply is checked with Zod, since it crosses a process boundary.
 */
export interface EngineConfig {
  readonly url: string;
  readonly apiKey: string;
}

/** `make dev`'s development key: what the dashboard uses when none is set, as make dev does. */
const DEV_KEY = "dev-only-key-not-for-production-use";

export function engineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  return {
    url: (env.SPOOL_URL ?? "http://127.0.0.1:7070").replace(/\/$/, ""),
    apiKey: env.SPOOL_API_KEY ?? DEV_KEY,
  };
}

const listRunsResponse = z.object({
  runs: z.array(runSummary),
  nextPageToken: z.string().optional(),
});

/** An error the engine answered with: its Connect code and message. */
export class EngineError extends Error {
  override readonly name = "EngineError";

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const connectError = z.object({ code: z.string(), message: z.string().optional() });

async function call<T>(
  config: EngineConfig,
  method: string,
  body: object,
  schema: z.ZodType<T>,
): Promise<T> {
  const response = await fetch(`${config.url}/spool.v1.RunService/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const reply: unknown = await response.json();
  if (!response.ok) {
    const error = connectError.safeParse(reply);
    throw error.success
      ? new EngineError(error.data.code, error.data.message ?? error.data.code)
      : new EngineError("unknown", `the engine answered HTTP ${String(response.status)}`);
  }
  return schema.parse(reply);
}

export interface RunFilter {
  readonly tenantId?: string;
  readonly workflow?: string;
  readonly status?: RunStatus;
  readonly pageToken?: string;
  readonly pageSize?: number;
}

export function listRuns(config: EngineConfig, filter: RunFilter) {
  return call(config, "ListRuns", filter, listRunsResponse);
}

export function getRun(config: EngineConfig, runId: string) {
  return call(config, "GetRun", { runId }, runDetailSchema);
}

export function cancelRun(config: EngineConfig, runId: string) {
  return call(
    config,
    "CancelRun",
    { runId },
    z.object({ cancelled: z.boolean(), status: z.string() }),
  );
}

export function replayRun(config: EngineConfig, runId: string, fromSeq: number) {
  return call(
    config,
    "ReplayRun",
    { runId, fromSeq },
    z.object({ runId: z.string(), created: z.boolean() }),
  );
}
