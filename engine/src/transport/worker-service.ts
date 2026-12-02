import type { ConnectRouter } from "@connectrpc/connect";
import {
  WorkerService,
  type ClaimTasksRequest,
  type CompleteTaskRequest,
  type ReportStepRequest,
} from "@spool/proto/spool/v1/workers_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import { LeaseLostError, StepMismatchError } from "../domain/errors.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { claimTasksForWorker, type ClaimTasksCommand } from "../services/claim-tasks.js";
import { completeTask, type CompleteTaskCommand } from "../services/complete-task.js";
import { reportStep, type ReportStepCommand } from "../services/report-step.js";
import { MAX_CLAIM_BATCH } from "../store/tasks.js";
import { jsonAsValue, name, parseOrThrow, payload, valueAsJson } from "./validation.js";

/** More workflows than any worker plausibly runs; bounds the claim query's array. */
const MAX_WORKFLOWS_PER_WORKER = 256;

/** Postgres bigint: larger task ids cannot exist and would fail the cast. */
const MAX_TASK_ID = 2n ** 63n - 1n;

const claimTasksSchema = z.object({
  workerId: name,
  workflows: z.array(name).min(1).max(MAX_WORKFLOWS_PER_WORKER),
  maxTasks: z.number().int().min(1).max(MAX_CLAIM_BATCH),
  queue: name.default("default"),
});

const completeTaskSchema = z.object({
  taskId: z.bigint().min(1n).max(MAX_TASK_ID),
  workerId: name,
  attempt: z.number().int().min(1),
  output: payload,
});

const reportStepSchema = z.object({
  taskId: z.bigint().min(1n).max(MAX_TASK_ID),
  workerId: name,
  attempt: z.number().int().min(1),
  seq: z.number().int().min(0),
  name,
  output: payload,
  durationMs: z.number().int().min(0),
});

function parseClaimTasks(request: ClaimTasksRequest): ClaimTasksCommand {
  return parseOrThrow(claimTasksSchema, {
    workerId: request.workerId,
    workflows: request.workflows,
    maxTasks: request.maxTasks,
    queue: request.queue,
  });
}

function parseCompleteTask(request: CompleteTaskRequest): CompleteTaskCommand {
  const parsed = parseOrThrow(completeTaskSchema, {
    taskId: request.taskId,
    workerId: request.workerId,
    attempt: request.attempt,
    output: valueAsJson(request.output, "output"),
  });
  return { ...parsed, taskId: parsed.taskId.toString() };
}

function parseReportStep(request: ReportStepRequest): ReportStepCommand {
  const parsed = parseOrThrow(reportStepSchema, {
    taskId: request.taskId,
    workerId: request.workerId,
    attempt: request.attempt,
    seq: request.seq,
    name: request.name,
    output: valueAsJson(request.output, "output"),
    durationMs: request.durationMs,
  });
  return { ...parsed, taskId: parsed.taskId.toString() };
}

export interface WorkerServiceDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  readonly logger: Logger;
  /** How long a claim holds a task before another worker may take it. */
  readonly leaseMs: number;
}

/** The temporary unary worker API (D18). Not shed by admission control: claiming drains the queue. */
export function registerWorkerService(router: ConnectRouter, deps: WorkerServiceDeps): void {
  router.service(WorkerService, {
    async claimTasks(request) {
      const command = parseClaimTasks(request);
      const tasks = await claimTasksForWorker(deps.sql, command, deps.leaseMs);
      for (const task of tasks) {
        deps.logger.debug(
          {
            runId: task.runId,
            taskId: task.taskId,
            attempt: task.attempt,
            workerId: command.workerId,
          },
          "task claimed",
        );
      }
      return {
        tasks: tasks.map((task) => ({
          taskId: BigInt(task.taskId),
          runId: task.runId,
          tenantId: task.tenantId,
          workflow: task.workflow,
          attempt: task.attempt,
          input: jsonAsValue(task.input),
          journal: task.journal.map((entry) => ({
            seq: entry.seq,
            name: entry.name,
            output: jsonAsValue(entry.output),
          })),
        })),
      };
    },

    async reportStep(request) {
      const command = parseReportStep(request);
      const log = {
        taskId: command.taskId,
        attempt: command.attempt,
        stepSeq: command.seq,
        workerId: command.workerId,
      };
      try {
        const result = await reportStep(deps, command);
        deps.logger.debug({ ...log, recorded: result.recorded }, "step reported");
        return result;
      } catch (error) {
        if (error instanceof LeaseLostError) deps.logger.warn(log, "stale step report rejected");
        // A deploy changed a workflow under a running run: the operator must act.
        if (error instanceof StepMismatchError)
          deps.logger.error(log, "step does not match journal");
        throw error;
      }
    },

    async completeTask(request) {
      const command = parseCompleteTask(request);
      const log = { taskId: command.taskId, attempt: command.attempt, workerId: command.workerId };
      try {
        const { runId } = await completeTask(deps, command);
        deps.logger.debug({ ...log, runId }, "run succeeded");
        return {};
      } catch (error) {
        // Expected whenever a worker stalls or dies; a steady stream means leases are too short.
        if (error instanceof LeaseLostError) deps.logger.warn(log, "stale completion rejected");
        throw error;
      }
    },
  });
}
