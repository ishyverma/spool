/**
 * Codes for a lost or refused database connection: SQLSTATE classes 08 (connection
 * exception) and 57P (operator intervention, such as a restart or terminated backend),
 * plus the driver's and the socket's own codes. Constraint violations and other errors
 * are deliberately absent: retrying them cannot help.
 */
const UNAVAILABLE_CODES = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "57P01",
  "57P02",
  "57P03",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);

/**
 * Postgres aborted the transaction because of a conflict with another one (deadlock
 * detected, or a serialization failure): the same transaction can succeed if run again.
 */
const CONFLICT_CODES = new Set(["40P01", "40001"]);

export function isTransactionConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    CONFLICT_CODES.has(error.code)
  );
}

export function isDatabaseUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNAVAILABLE_CODES.has(error.code)
  );
}
