import type { ISql, Sql, TransactionSql } from "postgres";

/** Anything that runs queries: the pool or an open transaction. */
export type Queryable = ISql;

/** The one way to change state: everything inside commits together or not at all. */
export async function withTransaction<T>(
  sql: Sql,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(work);
}
