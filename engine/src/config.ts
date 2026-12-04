import { z } from "zod";
import { MAX_PRICE_PER_MILLION_USD, type LlmPrices } from "./domain/llm.js";
import type { RetryPolicy } from "./domain/retry.js";

/** A whole number from an environment variable; rejects "", "1.5" and "80abc". */
const integer = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .prefault(String(fallback));

const databaseUrl = z.url({
  protocol: /^postgres(ql)?$/,
  error: "must be a postgres:// or postgresql:// URL",
});

const price = z.number().min(0).max(MAX_PRICE_PER_MILLION_USD);

/** `{"model": {"input": 3, "output": 15}}`: USD per million tokens. */
const llmPrices = z
  .string()
  .transform((text, context) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "must be a JSON object" });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string().min(1).max(128), z.strictObject({ input: price, output: price })))
  .prefault("{}");

const environment = z.object({
  DATABASE_URL: databaseUrl,
  /**
   * A direct connection to Postgres for what needs a session: the migrations' advisory lock
   * and LISTEN. Set it when DATABASE_URL points at a transaction pooler such as PgBouncer;
   * it defaults to DATABASE_URL.
   */
  SPOOL_DIRECT_DATABASE_URL: databaseUrl.optional(),
  SPOOL_API_KEY: z.string().min(32, "must be at least 32 characters"),
  SPOOL_HOST: z.string().min(1).prefault("127.0.0.1"),
  SPOOL_PORT: integer(0, 65_535, 7070),
  /** Triggers are shed with 429 once this many tasks are queued or running. */
  SPOOL_MAX_QUEUE_DEPTH: integer(1, 100_000_000, 100_000),
  SPOOL_RETRY_AFTER_SECONDS: integer(1, 3600, 2),
  /** Postgres connections per engine process; bounded so replicas cannot exhaust Postgres. */
  SPOOL_DB_POOL_SIZE: integer(1, 1000, 10),
  /** How long a worker's claim holds a task before another worker may take it. */
  SPOOL_LEASE_SECONDS: integer(1, 3600, 30),
  /** How often each engine returns expired leases to the queue; recovery takes lease + this. */
  SPOOL_REAPER_INTERVAL_MS: integer(10, 60_000, 500),
  /** How often each engine queues sleeping runs whose time has come; a sleep ends up to this late. */
  SPOOL_WAKER_INTERVAL_MS: integer(10, 60_000, 250),
  /** How often a worker stream with free slots looks for work; the wake-up latency when idle. */
  SPOOL_POLL_INTERVAL_MS: integer(10, 10_000, 250),
  /** The first retry of a failed step waits up to this long; each retry doubles it (PRD §5). */
  SPOOL_RETRY_BASE_MS: integer(1, 3_600_000, 1000),
  /** No retry of a failed step waits longer than this. */
  SPOOL_RETRY_CAP_MS: integer(1, 86_400_000, 600_000),
  /** A run whose lease expires this many times in a row without progress fails (D9). */
  SPOOL_MAX_LEASE_EXPIRIES: integer(1, 100, 5),
  /** TCP connections one engine holds at once; the rest are closed on arrival. */
  SPOOL_MAX_CONNECTIONS: integer(1, 1_000_000, 10_000),
  /** Worker streams one engine serves at once; each may poll the database. */
  SPOOL_MAX_WORKER_STREAMS: integer(1, 100_000, 1000),
  /** How often a run's event stream (SSE) looks for a change; one small query each. */
  SPOOL_EVENT_POLL_INTERVAL_MS: integer(50, 60_000, 500),
  /** Run event streams (SSE) one engine serves at once; the rest are refused with 503. */
  SPOOL_MAX_EVENT_STREAMS: integer(1, 100_000, 1000),
  /** Step reports recorded per transaction at most (group commit). */
  SPOOL_GROUP_COMMIT_MAX_BATCH: integer(1, 1000, 100),
  /** Step-report transactions in progress at once; each holds a pooled connection. */
  SPOOL_GROUP_COMMIT_FLUSHES: integer(1, 1000, 4),
  /** Prices for ctx.llm steps by model; a model without one is recorded with no cost. */
  SPOOL_LLM_PRICES: llmPrices,
  SPOOL_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).prefault("info"),
  /**
   * Where to send traces, one per run (OTLP over HTTP, such as Jaeger's or Tempo's
   * http://host:4318/v1/traces). Unset, nothing is traced.
   */
  SPOOL_OTLP_TRACES_URL: z.url({ protocol: /^https?$/ }).optional(),
});

export interface Config {
  readonly databaseUrl: string;
  /** For migrations and LISTEN, which need a session; DATABASE_URL unless set. */
  readonly directDatabaseUrl: string;
  readonly apiKey: string;
  readonly host: string;
  readonly port: number;
  readonly maxQueueDepth: number;
  readonly retryAfterSeconds: number;
  readonly dbPoolSize: number;
  readonly leaseMs: number;
  readonly reaperIntervalMs: number;
  readonly wakerIntervalMs: number;
  readonly pollIntervalMs: number;
  readonly retry: RetryPolicy;
  readonly maxLeaseExpiries: number;
  readonly maxConnections: number;
  readonly maxWorkerStreams: number;
  readonly eventPollIntervalMs: number;
  readonly maxEventStreams: number;
  readonly llmPrices: LlmPrices;
  readonly groupCommit: { readonly maxBatch: number; readonly maxFlushes: number };
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
  /** OTLP/HTTP traces endpoint; undefined turns tracing off. */
  readonly otlpTracesUrl: string | undefined;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly code = "INVALID_CONFIG";
}

type Environment = Readonly<Record<string, string | undefined>>;

function parse<T>(schema: z.ZodType<T>, env: Environment): T {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Only variable names and our own messages: values can contain credentials.
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new ConfigError(`invalid environment: ${problems.join("; ")}`);
  }
  return parsed.data;
}

/** For tools that only touch the database, such as migrations: needs nothing else. */
export function loadDatabaseUrl(env: Environment): string {
  return parse(z.object({ DATABASE_URL: databaseUrl }), env).DATABASE_URL;
}

export function loadConfig(env: Environment): Config {
  const values = parse(
    environment.refine((v) => v.SPOOL_RETRY_BASE_MS <= v.SPOOL_RETRY_CAP_MS, {
      path: ["SPOOL_RETRY_CAP_MS"],
      error: "must be at least SPOOL_RETRY_BASE_MS",
    }),
    env,
  );
  return {
    databaseUrl: values.DATABASE_URL,
    directDatabaseUrl: values.SPOOL_DIRECT_DATABASE_URL ?? values.DATABASE_URL,
    apiKey: values.SPOOL_API_KEY,
    host: values.SPOOL_HOST,
    port: values.SPOOL_PORT,
    maxQueueDepth: values.SPOOL_MAX_QUEUE_DEPTH,
    retryAfterSeconds: values.SPOOL_RETRY_AFTER_SECONDS,
    dbPoolSize: values.SPOOL_DB_POOL_SIZE,
    leaseMs: values.SPOOL_LEASE_SECONDS * 1000,
    reaperIntervalMs: values.SPOOL_REAPER_INTERVAL_MS,
    wakerIntervalMs: values.SPOOL_WAKER_INTERVAL_MS,
    pollIntervalMs: values.SPOOL_POLL_INTERVAL_MS,
    retry: { baseMs: values.SPOOL_RETRY_BASE_MS, capMs: values.SPOOL_RETRY_CAP_MS },
    maxLeaseExpiries: values.SPOOL_MAX_LEASE_EXPIRIES,
    maxConnections: values.SPOOL_MAX_CONNECTIONS,
    maxWorkerStreams: values.SPOOL_MAX_WORKER_STREAMS,
    eventPollIntervalMs: values.SPOOL_EVENT_POLL_INTERVAL_MS,
    maxEventStreams: values.SPOOL_MAX_EVENT_STREAMS,
    llmPrices: new Map(Object.entries(values.SPOOL_LLM_PRICES)),
    groupCommit: {
      maxBatch: values.SPOOL_GROUP_COMMIT_MAX_BATCH,
      maxFlushes: values.SPOOL_GROUP_COMMIT_FLUSHES,
    },
    logLevel: values.SPOOL_LOG_LEVEL,
    otlpTracesUrl: values.SPOOL_OTLP_TRACES_URL,
  };
}
