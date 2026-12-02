import { createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { RunService } from "@spool/proto/spool/v1/runs_pb";
import { WorkerService } from "@spool/proto/spool/v1/workers_pb";
import { pino, type Logger } from "pino";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import { AdmissionControl } from "../../src/services/admission.js";
import { startServer, type RunningServer } from "../../src/transport/server.js";
import type { TestDatabase } from "./database.js";

export const TEST_API_KEY = "test-key-".padEnd(40, "x");

export interface TestServerOptions {
  readonly logger?: Logger;
  readonly admission?: AdmissionControl;
  readonly metrics?: EngineMetrics;
  readonly leaseMs?: number;
  readonly drainTimeoutMs?: number;
  readonly protocolDetectTimeoutMs?: number;
}

export function startTestServer(
  db: TestDatabase,
  options: TestServerOptions = {},
): Promise<RunningServer> {
  return startServer({
    sql: db.sql,
    logger: options.logger ?? pino({ level: "silent" }),
    admission:
      options.admission ?? new AdmissionControl({ maxQueueDepth: 1_000_000, retryAfterSeconds: 1 }),
    metrics: options.metrics ?? createMetrics(),
    leaseMs: options.leaseMs ?? 30_000,
    apiKey: TEST_API_KEY,
    host: "127.0.0.1",
    port: 0,
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    ...(options.protocolDetectTimeoutMs === undefined
      ? {}
      : { protocolDetectTimeoutMs: options.protocolDetectTimeoutMs }),
  });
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

function transport(url: string, options: ClientOptions) {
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

export function workerClient(
  url: string,
  options: ClientOptions = {},
): Client<typeof WorkerService> {
  return createClient(WorkerService, transport(url, options));
}
