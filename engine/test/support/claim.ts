import type { Sql } from "postgres";
import {
  claimTasksForWorker,
  type ClaimTasksCommand,
  type TaskAssignment,
} from "../../src/services/claim-tasks.js";

/** The tasks one claim leased, for tests that need claimed work rather than whose turn. */
export async function claimAssignments(
  sql: Sql,
  command: ClaimTasksCommand,
  leaseMs: number,
): Promise<TaskAssignment[]> {
  return (await claimTasksForWorker(sql, command, leaseMs)).tasks;
}
