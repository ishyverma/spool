import type { ISql, Sql, TransactionSql } from "postgres";
import { DatabaseUnavailableError } from "../domain/errors.js";
import { isDatabaseUnavailable } from "./errors.js";

/** Anything that runs queries: the pool or an open transaction. */
export type Queryable = ISql;

/**
 * The one way to change state: everything inside commits together or not at all. A lost
 * connection becomes DatabaseUnavailableError, so callers can tell an outage, which is
 * worth retrying, from a bug. The transaction may have committed before the connection
 * dropped; callers that retry rely on idempotency keys to make that safe.
 */
export async function withTransaction<T>(
  sql: Sql,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  try {
    return await sql.begin(work);
  } catch (error) {
    if (isDatabaseUnavailable(error)) throw new DatabaseUnavailableError({ cause: error });
    throw error;
  }
}
