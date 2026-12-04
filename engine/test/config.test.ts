import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, loadDatabaseUrl } from "../src/config.js";

const KEY = "k".repeat(32);
const valid = { DATABASE_URL: "postgres://spool:pw@localhost:5432/spool", SPOOL_API_KEY: KEY };

function loadFailure(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected loadConfig to reject this environment");
}

describe("loadConfig", () => {
  it("applies defaults to a minimal environment", () => {
    expect(loadConfig(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      directDatabaseUrl: valid.DATABASE_URL,
      apiKey: KEY,
      host: "127.0.0.1",
      port: 7070,
      maxQueueDepth: 100_000,
      retryAfterSeconds: 2,
      dbPoolSize: 10,
      leaseMs: 30_000,
      reaperIntervalMs: 500,
      wakerIntervalMs: 250,
      pollIntervalMs: 250,
      retry: { baseMs: 1000, capMs: 600_000 },
      maxLeaseExpiries: 5,
      maxConnections: 10_000,
      maxWorkerStreams: 1000,
      eventPollIntervalMs: 500,
      maxEventStreams: 1000,
      llmPrices: new Map(),
      groupCommit: { maxBatch: 100, maxFlushes: 4 },
      logLevel: "info",
      otlpTracesUrl: undefined,
    });
  });

  it("reads every setting", () => {
    const config = loadConfig({
      ...valid,
      SPOOL_HOST: "0.0.0.0",
      SPOOL_PORT: "0",
      SPOOL_MAX_QUEUE_DEPTH: "5",
      SPOOL_RETRY_AFTER_SECONDS: "30",
      SPOOL_DB_POOL_SIZE: "4",
      SPOOL_LEASE_SECONDS: "5",
      SPOOL_REAPER_INTERVAL_MS: "250",
      SPOOL_WAKER_INTERVAL_MS: "75",
      SPOOL_POLL_INTERVAL_MS: "50",
      SPOOL_RETRY_BASE_MS: "200",
      SPOOL_RETRY_CAP_MS: "60000",
      SPOOL_MAX_LEASE_EXPIRIES: "2",
      SPOOL_MAX_CONNECTIONS: "50",
      SPOOL_MAX_WORKER_STREAMS: "20",
      SPOOL_EVENT_POLL_INTERVAL_MS: "100",
      SPOOL_MAX_EVENT_STREAMS: "5",
      SPOOL_LLM_PRICES: '{"claude-sonnet-5-5":{"input":3,"output":15}}',
      SPOOL_GROUP_COMMIT_MAX_BATCH: "50",
      SPOOL_GROUP_COMMIT_FLUSHES: "2",
      SPOOL_LOG_LEVEL: "debug",
      SPOOL_OTLP_TRACES_URL: "http://jaeger:4318/v1/traces",
    });

    expect(config).toMatchObject({
      host: "0.0.0.0",
      port: 0,
      maxQueueDepth: 5,
      retryAfterSeconds: 30,
      dbPoolSize: 4,
      leaseMs: 5000,
      reaperIntervalMs: 250,
      wakerIntervalMs: 75,
      pollIntervalMs: 50,
      retry: { baseMs: 200, capMs: 60_000 },
      maxLeaseExpiries: 2,
      maxConnections: 50,
      maxWorkerStreams: 20,
      eventPollIntervalMs: 100,
      maxEventStreams: 5,
      llmPrices: new Map([["claude-sonnet-5-5", { input: 3, output: 15 }]]),
      groupCommit: { maxBatch: 50, maxFlushes: 2 },
      logLevel: "debug",
      otlpTracesUrl: "http://jaeger:4318/v1/traces",
    });
  });

  it("uses a separate direct URL for sessions when one is given", () => {
    const config = loadConfig({
      ...valid,
      DATABASE_URL: "postgres://spool@pgbouncer:6432/spool",
      SPOOL_DIRECT_DATABASE_URL: "postgres://spool@postgres:5432/spool",
    });
    expect(config).toMatchObject({
      databaseUrl: "postgres://spool@pgbouncer:6432/spool",
      directDatabaseUrl: "postgres://spool@postgres:5432/spool",
    });
  });

  it("accepts the postgresql:// scheme", () => {
    expect(loadConfig({ ...valid, DATABASE_URL: "postgresql://localhost/spool" }).databaseUrl).toBe(
      "postgresql://localhost/spool",
    );
  });

  it.each([
    ["DATABASE_URL", { DATABASE_URL: undefined }],
    ["DATABASE_URL", { DATABASE_URL: "" }],
    ["DATABASE_URL", { DATABASE_URL: "localhost:5432" }],
    ["DATABASE_URL", { DATABASE_URL: "mysql://localhost/spool" }],
    ["SPOOL_DIRECT_DATABASE_URL", { SPOOL_DIRECT_DATABASE_URL: "mysql://localhost/spool" }],
    ["SPOOL_API_KEY", { SPOOL_API_KEY: undefined }],
    ["SPOOL_API_KEY", { SPOOL_API_KEY: "k".repeat(31) }],
    ["SPOOL_PORT", { SPOOL_PORT: "" }],
    ["SPOOL_PORT", { SPOOL_PORT: "65536" }],
    ["SPOOL_PORT", { SPOOL_PORT: "80abc" }],
    ["SPOOL_PORT", { SPOOL_PORT: "-1" }],
    ["SPOOL_MAX_QUEUE_DEPTH", { SPOOL_MAX_QUEUE_DEPTH: "0" }],
    ["SPOOL_RETRY_AFTER_SECONDS", { SPOOL_RETRY_AFTER_SECONDS: "1.5" }],
    ["SPOOL_LOG_LEVEL", { SPOOL_LOG_LEVEL: "verbose" }],
    ["SPOOL_DB_POOL_SIZE", { SPOOL_DB_POOL_SIZE: "0" }],
    ["SPOOL_LEASE_SECONDS", { SPOOL_LEASE_SECONDS: "0" }],
    ["SPOOL_LEASE_SECONDS", { SPOOL_LEASE_SECONDS: "3601" }],
    ["SPOOL_REAPER_INTERVAL_MS", { SPOOL_REAPER_INTERVAL_MS: "9" }],
    ["SPOOL_REAPER_INTERVAL_MS", { SPOOL_REAPER_INTERVAL_MS: "60001" }],
    ["SPOOL_WAKER_INTERVAL_MS", { SPOOL_WAKER_INTERVAL_MS: "9" }],
    ["SPOOL_WAKER_INTERVAL_MS", { SPOOL_WAKER_INTERVAL_MS: "60001" }],
    ["SPOOL_POLL_INTERVAL_MS", { SPOOL_POLL_INTERVAL_MS: "9" }],
    ["SPOOL_POLL_INTERVAL_MS", { SPOOL_POLL_INTERVAL_MS: "10001" }],
    ["SPOOL_RETRY_BASE_MS", { SPOOL_RETRY_BASE_MS: "0" }],
    ["SPOOL_RETRY_CAP_MS", { SPOOL_RETRY_CAP_MS: "86400001" }],
    ["SPOOL_RETRY_CAP_MS", { SPOOL_RETRY_BASE_MS: "5000", SPOOL_RETRY_CAP_MS: "1000" }],
    ["SPOOL_MAX_LEASE_EXPIRIES", { SPOOL_MAX_LEASE_EXPIRIES: "0" }],
    ["SPOOL_MAX_LEASE_EXPIRIES", { SPOOL_MAX_LEASE_EXPIRIES: "101" }],
    ["SPOOL_MAX_CONNECTIONS", { SPOOL_MAX_CONNECTIONS: "0" }],
    ["SPOOL_MAX_WORKER_STREAMS", { SPOOL_MAX_WORKER_STREAMS: "0" }],
    ["SPOOL_MAX_WORKER_STREAMS", { SPOOL_MAX_WORKER_STREAMS: "100001" }],
    ["SPOOL_GROUP_COMMIT_MAX_BATCH", { SPOOL_GROUP_COMMIT_MAX_BATCH: "0" }],
    ["SPOOL_GROUP_COMMIT_FLUSHES", { SPOOL_GROUP_COMMIT_FLUSHES: "0" }],
    ["SPOOL_LLM_PRICES", { SPOOL_LLM_PRICES: "not json" }],
    ["SPOOL_LLM_PRICES", { SPOOL_LLM_PRICES: "[]" }],
    ["SPOOL_LLM_PRICES", { SPOOL_LLM_PRICES: '{"m":{"input":-1,"output":1}}' }],
    ["SPOOL_LLM_PRICES", { SPOOL_LLM_PRICES: '{"m":{"input":1}}' }],
    ["SPOOL_LLM_PRICES", { SPOOL_LLM_PRICES: '{"m":{"input":1,"output":1001}}' }],
    ["SPOOL_EVENT_POLL_INTERVAL_MS", { SPOOL_EVENT_POLL_INTERVAL_MS: "49" }],
    ["SPOOL_MAX_EVENT_STREAMS", { SPOOL_MAX_EVENT_STREAMS: "0" }],
    ["SPOOL_OTLP_TRACES_URL", { SPOOL_OTLP_TRACES_URL: "jaeger:4318" }],
    ["SPOOL_OTLP_TRACES_URL", { SPOOL_OTLP_TRACES_URL: "ftp://jaeger/v1/traces" }],
  ])("refuses to start on a bad %s", (variable, overrides) => {
    const error = loadFailure({ ...valid, ...overrides });

    expect(error.code).toBe("INVALID_CONFIG");
    expect(error.message).toContain(variable);
  });

  it("loads just the database URL for tools, without engine settings", () => {
    expect(loadDatabaseUrl({ DATABASE_URL: valid.DATABASE_URL })).toBe(valid.DATABASE_URL);
    expect(() => loadDatabaseUrl({ DATABASE_URL: "mysql://localhost/spool" })).toThrow(ConfigError);
  });

  it("never echoes rejected values, which may hold secrets", () => {
    const error = loadFailure({
      DATABASE_URL: "mysql://spool:hunter2@localhost/spool",
      SPOOL_API_KEY: "short-secret",
    });

    expect(error.message).not.toMatch(/hunter2|short-secret/);
  });
});
