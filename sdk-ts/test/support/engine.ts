import type { JsonValue } from "@bufbuild/protobuf";
import { createTestDatabase, type TestDatabase } from "../../../engine/test/support/database.js";
import { runClient, startTestServer, transport } from "../../../engine/test/support/server.js";
import { json } from "../../../engine/test/support/stream-worker.js";
import type { LlmPrices } from "../../../engine/src/domain/llm.js";
import type { EngineMetrics } from "../../../engine/src/observability/metrics.js";
import type { RunTracer } from "../../../engine/src/observability/tracing.js";
import type { RunningServer } from "../../../engine/src/transport/server.js";
import type { Logger } from "../../src/logger.js";
import { Worker, type WorkerOptions } from "../../src/worker.js";

export { createTestDatabase, type TestDatabase };

/** An engine on its own port that a test can stop and start again at the same address. */
export class TestEngine {
  #server: RunningServer | undefined;
  #stopping = new AbortController();
  #port = 0;

  private constructor(
    readonly db: TestDatabase,
    readonly leaseMs: number,
    readonly drainTimeoutMs: number,
    readonly idleTimeoutMs: number | undefined,
    readonly llmPrices: LlmPrices,
    readonly metrics: EngineMetrics | undefined,
    readonly tracer: RunTracer | undefined,
  ) {}

  /** `drainTimeoutMs`: how long a stop waits for requests in progress before cutting them. */
  static async start(
    db: TestDatabase,
    options: {
      leaseMs?: number;
      drainTimeoutMs?: number;
      idleTimeoutMs?: number;
      llmPrices?: LlmPrices;
      /** Counted into by the engine; one per engine unless given. */
      metrics?: EngineMetrics;
      tracer?: RunTracer;
    } = {},
  ): Promise<TestEngine> {
    const engine = new TestEngine(
      db,
      options.leaseMs ?? 30_000,
      options.drainTimeoutMs ?? 5000,
      options.idleTimeoutMs,
      options.llmPrices ?? new Map(),
      options.metrics,
      options.tracer,
    );
    await engine.restart();
    return engine;
  }

  get url(): string {
    if (this.#server === undefined) throw new Error("the engine is stopped");
    return this.#server.url;
  }

  /** Shuts down the way the engine process does: streams end first, then the server. */
  async stop(): Promise<void> {
    const server = this.#server;
    if (server === undefined) return;
    this.#server = undefined;
    this.#stopping.abort();
    await server.close();
  }

  async restart(): Promise<void> {
    await this.stop();
    this.#stopping = new AbortController();
    this.#server = await startTestServer(this.db, {
      leaseMs: this.leaseMs,
      stopping: this.#stopping.signal,
      port: this.#port,
      drainTimeoutMs: this.drainTimeoutMs,
      ...(this.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.idleTimeoutMs }),
      llmPrices: this.llmPrices,
      ...(this.metrics === undefined ? {} : { metrics: this.metrics }),
      ...(this.tracer === undefined ? {} : { tracer: this.tracer }),
    });
    this.#port = Number(new URL(this.#server.url).port);
  }

  async trigger(workflow: string, queue: string, input: JsonValue): Promise<string> {
    const { runId } = await runClient(this.url).triggerRun({
      tenantId: "t",
      workflow,
      queue,
      input: json(input),
    });
    return runId;
  }

  /** A worker on this engine with test-speed backoff; started, and stopped by `stopAll`. */
  worker(options: Omit<WorkerOptions, "transport" | "url" | "apiKey">): Worker {
    const worker = new Worker({
      backoff: { baseMs: 10, capMs: 100 },
      ...options,
      transport: transport(this.url),
    });
    worker.start();
    return worker;
  }
}

export async function runStatus(db: TestDatabase, runId: string) {
  const [row] = await db.sql<{ status: string; output: JsonValue }[]>`
    SELECT status, output FROM runs WHERE id = ${runId}`;
  if (row === undefined) throw new Error(`no run ${runId}`);
  return row;
}

export async function journal(db: TestDatabase, runId: string) {
  return db.sql<{ seq: number; name: string; output: JsonValue }[]>`
    SELECT seq, name, output FROM steps WHERE run_id = ${runId} ORDER BY seq`;
}

export interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly fields: Record<string, unknown>;
  readonly message: string;
}

/** Keeps every log line so tests can assert on what the worker reported. */
export function memoryLogger(): Logger & { readonly entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const at =
    (level: LogEntry["level"]) =>
    (fields: object, message: string): void => {
      entries.push({ level, fields: { ...fields }, message });
    };
  return { entries, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
