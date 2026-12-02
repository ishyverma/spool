import { z } from "zod";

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

const environment = z.object({
  DATABASE_URL: databaseUrl,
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
  /** How often a worker stream with free slots looks for work; the wake-up latency when idle. */
  SPOOL_POLL_INTERVAL_MS: integer(10, 10_000, 250),
  SPOOL_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).prefault("info"),
});

export interface Config {
  readonly databaseUrl: string;
  readonly apiKey: string;
  readonly host: string;
  readonly port: number;
  readonly maxQueueDepth: number;
  readonly retryAfterSeconds: number;
  readonly dbPoolSize: number;
  readonly leaseMs: number;
  readonly reaperIntervalMs: number;
  readonly pollIntervalMs: number;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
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
  const values = parse(environment, env);
  return {
    databaseUrl: values.DATABASE_URL,
    apiKey: values.SPOOL_API_KEY,
    host: values.SPOOL_HOST,
    port: values.SPOOL_PORT,
    maxQueueDepth: values.SPOOL_MAX_QUEUE_DEPTH,
    retryAfterSeconds: values.SPOOL_RETRY_AFTER_SECONDS,
    dbPoolSize: values.SPOOL_DB_POOL_SIZE,
    leaseMs: values.SPOOL_LEASE_SECONDS * 1000,
    reaperIntervalMs: values.SPOOL_REAPER_INTERVAL_MS,
    pollIntervalMs: values.SPOOL_POLL_INTERVAL_MS,
    logLevel: values.SPOOL_LOG_LEVEL,
  };
}
