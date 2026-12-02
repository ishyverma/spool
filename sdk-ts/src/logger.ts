/** The logging the SDK needs; a pino logger fits it as is. */
export interface Logger {
  debug(fields: object, message: string): void;
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

/** The default: warnings and errors to the console, nothing else. */
export const consoleLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (fields, message) => {
    console.warn(`[spool] ${message}`, fields);
  },
  error: (fields, message) => {
    console.error(`[spool] ${message}`, fields);
  },
};
