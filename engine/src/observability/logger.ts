import { destination, pino, type Logger } from "pino";
import type { Config } from "../config.js";

/**
 * Structured JSON logs on stdout. Synchronous writes so the last lines before an exit,
 * including a crash, are never lost; revisit if logging shows up in benchmarks.
 */
export function createLogger(level: Config["logLevel"]): Logger {
  return pino({ level, base: { service: "spool-engine" } }, destination({ sync: true }));
}
