import type { ISql, Sql, TransactionSql } from "postgres";

/** Anything that runs queries: the pool or an open transaction. */
export type Queryable = ISql;

/** The one way to change state: everything inside commits together or not at all. */
export async function withTransaction<T>(
  sql: Sql,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  // begin() types its result as UnwrapPromiseArray<T>, which only differs from T when T is
  // an array of promises; `work` already awaits, so the value is a T.
  return (await sql.begin(work)) as T;
}
