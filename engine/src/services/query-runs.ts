import type { Sql } from "postgres";
import { RunNotFoundError } from "../domain/errors.js";
import {
  getRunDetail,
  listRuns,
  type RunDetail,
  type RunFilter,
  type RunPage,
} from "../store/run-views.js";

export type { RunDetail, RunFilter, RunPage };

/** A page of runs, newest first (F16). Read-only: one statement, no transaction. */
export function findRuns(sql: Sql, filter: RunFilter): Promise<RunPage> {
  return listRuns(sql, filter);
}

/** Everything recorded about one run; RunNotFoundError when there is no such run. */
export async function getRun(sql: Sql, runId: string): Promise<RunDetail> {
  const run = await getRunDetail(sql, runId);
  if (run === undefined) throw new RunNotFoundError();
  return run;
}
