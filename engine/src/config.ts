import { z } from "zod";

/** A whole number from an environment variable; rejects "", "1.5" and "80abc". */
const integer = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .prefault(String(fallback));

const environment = z.object({
  DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: "must be a postgres:// or postgresql:// URL",
  }),
  SPOOL_API_KEY: z.string().min(32, "must be at least 32 characters"),
  SPOOL_HOST: z.string().min(1).prefault("127.0.0.1"),
  SPOOL_PORT: integer(0, 65_535, 7070),
  /** Triggers are shed with 429 once this many tasks are queued or running. */
  SPOOL_MAX_QUEUE_DEPTH: integer(1, 100_000_000, 100_000),
  SPOOL_RETRY_AFTER_SECONDS: integer(1, 3600, 2),
  SPOOL_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).prefault("info"),
});

export interface Config {
  readonly databaseUrl: string;
  readonly apiKey: string;
  readonly host: string;
  readonly port: number;
  readonly maxQueueDepth: number;
  readonly retryAfterSeconds: number;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly code = "INVALID_CONFIG";
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = environment.safeParse(env);
  if (!parsed.success) {
    // Only variable names and our own messages: values can contain credentials.
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new ConfigError(`invalid environment: ${problems.join("; ")}`);
  }
  const values = parsed.data;
  return {
    databaseUrl: values.DATABASE_URL,
    apiKey: values.SPOOL_API_KEY,
    host: values.SPOOL_HOST,
    port: values.SPOOL_PORT,
    maxQueueDepth: values.SPOOL_MAX_QUEUE_DEPTH,
    retryAfterSeconds: values.SPOOL_RETRY_AFTER_SECONDS,
    logLevel: values.SPOOL_LOG_LEVEL,
  };
}
