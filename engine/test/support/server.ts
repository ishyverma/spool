import { randomUUID } from "node:crypto";
import { startLiveRuns } from "../../src/loops/live-runs.js";
import { parseTokenPayload, TokenHub, TokenRelay } from "../../src/services/live-tokens.js";
import { RunWatches } from "../../src/services/run-watches.js";
import { createClient, type Client, type Interceptor, type Transport } from "@connectrpc/connect";
import { createConnectTransport, createGrpcTransport } from "@connectrpc/connect-node";
import { RunService } from "@spool/proto/spool/v1/runs_pb";
import { pino, type Logger } from "pino";
import type { Sql } from "postgres";
import type { LlmPrices } from "../../src/domain/llm.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { RunTracer } from "../../src/observability/tracing.js";
import { AdmissionControl } from "../../src/services/admission.js";
import { startTaskListener } from "../../src/loops/listener.js";
import { TaskNotifier } from "../../src/services/notifier.js";
import { Wakeups } from "../../src/services/wakeups.js";
import { startServer, type RunningServer } from "../../src/transport/server.js";
import type { TestDatabase } from "./database.js";

export const TEST_API_KEY = "test-key-".padEnd(40, "x");

export interface TestServerOptions {
  readonly logger?: Logger;
  readonly admission?: AdmissionControl;
  readonly metrics?: EngineMetrics;
  readonly tracer?: RunTracer;
  readonly eventPollIntervalMs?: number;
  readonly maxEventStreams?: number;
  readonly leaseMs?: number;
  /** How often a worker stream with free slots polls for tasks; short by default in tests. */
  readonly pollIntervalMs?: number;
  /** When a failed step runs again; short by default in tests. */
  readonly retry?: { readonly baseMs: number; readonly capMs: number };
  /** Aborting it ends every worker stream, as engine shutdown does. */
  readonly stopping?: AbortSignal;
  /** Defaults to the test database's pool; chaos tests pass a pool whose connections get killed. */
  readonly sql?: Sql;
  readonly drainTimeoutMs?: number;
  readonly protocolDetectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly maxWorkerStreams?: number;
  readonly llmPrices?: LlmPrices;
  readonly groupCommit?: { readonly maxBatch: number; readonly maxFlushes: number };
  /** False runs without LISTEN wake-ups, so streams rely on the poll alone. */
  readonly listen?: boolean;
  /** Defaults to a free port; a fixed one lets a test restart the engine at the same address. */
  readonly port?: number;
}

/**
 * The API and worker service on their own port, with the engine's LISTEN wake-ups (on the
 * test database) unless `listen` is false. Closing stops both.
 */
export async function startTestServer(
  db: TestDatabase,
  options: TestServerOptions = {},
): Promise<RunningServer> {
  const wakeups = new Wakeups();
  const logger = options.logger ?? pino({ level: "silent" });
  const hub = new TokenHub();
  const listener =
    options.listen === false
      ? undefined
      : await startTaskListener({
          databaseUrl: db.url,
          wakeups,
          logger,
          onTokens: (payload) => {
            const tokens = parseTokenPayload(payload);
            if (tokens !== undefined) hub.deliver(tokens);
          },
        });
  // Live tokens need the listener, as in the engine; a fast refresh keeps tests quick.
  const live =
    listener === undefined
      ? undefined
      : {
          hub,
          watches: new RunWatches(options.sql ?? db.sql, randomUUID(), logger),
          relay: new TokenRelay((payload) => listener.publishTokens(payload), logger),
        };
  const liveRuns =
    live === undefined
      ? undefined
      : startLiveRuns({ sql: options.sql ?? db.sql, ...live, logger, refreshMs: 50 });
  const notifier = new TaskNotifier(
    wakeups,
    (payload) => listener?.publish(payload) ?? Promise.resolve(),
    logger,
  );
  const server = await startServer({
    sql: options.sql ?? db.sql,
    logger,
    wakeups,
    notifier,
    admission:
      options.admission ?? new AdmissionControl({ maxQueueDepth: 1_000_000, retryAfterSeconds: 1 }),
    metrics: options.metrics ?? createMetrics(),
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(live === undefined ? {} : { live }),
    eventPollIntervalMs: options.eventPollIntervalMs ?? 50,
    ...(options.maxEventStreams === undefined ? {} : { maxEventStreams: options.maxEventStreams }),
    leaseMs: options.leaseMs ?? 30_000,
    pollIntervalMs: options.pollIntervalMs ?? 10,
    retry: options.retry ?? { baseMs: 10, capMs: 100 },
    stopping: options.stopping ?? new AbortController().signal,
    apiKey: TEST_API_KEY,
    host: "127.0.0.1",
    port: options.port ?? 0,
    maxConnections: options.maxConnections ?? 10_000,
    maxWorkerStreams: options.maxWorkerStreams ?? 1000,
    llmPrices: options.llmPrices ?? new Map(),
    groupCommit: options.groupCommit ?? { maxBatch: 100, maxFlushes: 4 },
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    ...(options.protocolDetectTimeoutMs === undefined
      ? {}
      : { protocolDetectTimeoutMs: options.protocolDetectTimeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
  });
  return {
    url: server.url,
    async close() {
      await server.close();
      await liveRuns?.stop();
      await listener?.stop();
    },
  };
}

export function withApiKey(key: string): Interceptor {
  return (next) => (request) => {
    request.header.set("authorization", `Bearer ${key}`);
    return next(request);
  };
}

interface ClientOptions {
  readonly binary?: boolean;
  readonly apiKey?: string | null;
}

export function transport(url: string, options: ClientOptions = {}): Transport {
  const apiKey = options.apiKey === undefined ? TEST_API_KEY : options.apiKey;
  return createConnectTransport({
    baseUrl: url,
    httpVersion: "2",
    useBinaryFormat: options.binary ?? true,
    interceptors: apiKey === null ? [] : [withApiKey(apiKey)],
  });
}

export function runClient(url: string, options: ClientOptions = {}): Client<typeof RunService> {
  return createClient(RunService, transport(url, options));
}

/** gRPC proper, as a Go or Python gRPC client would speak it. */
export function grpcTransport(url: string, options: ClientOptions = {}): Transport {
  const apiKey = options.apiKey === undefined ? TEST_API_KEY : options.apiKey;
  return createGrpcTransport({
    baseUrl: url,
    interceptors: apiKey === null ? [] : [withApiKey(apiKey)],
  });
}
