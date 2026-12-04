import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { RunDetail } from "../services/query-runs.js";
import type { RunSummaryRow } from "../store/run-views.js";
import { jsonAsValue } from "./validation.js";

/** A run row as a RunSummary message. */
export function summary(run: RunSummaryRow) {
  return {
    runId: run.id,
    tenantId: run.tenantId,
    workflow: run.workflow,
    status: run.status,
    createdAt: timestampFromDate(run.createdAt),
    updatedAt: timestampFromDate(run.updatedAt),
    ...(run.idempotencyKey === null ? {} : { idempotencyKey: run.idempotencyKey }),
    ...(run.concurrencyKey === null ? {} : { concurrencyKey: run.concurrencyKey }),
    ...(run.queue === null ? {} : { queue: run.queue }),
    ...(run.replayOf === null ? {} : { replayOf: run.replayOf }),
    ...(run.replayFrom === null ? {} : { replayFrom: run.replayFrom }),
  };
}

/** A timestamp from inside a JSON part of the run's row, where Postgres wrote it as text. */
const at = (iso: string) => timestampFromDate(new Date(iso));

/** Everything recorded about a run as a GetRunResponse message: the API's and SSE's shape. */
export function detail(run: RunDetail) {
  return {
    run: summary(run),
    input: jsonAsValue(run.input),
    ...(run.output === null ? {} : { output: jsonAsValue(run.output) }),
    ...(run.error === null ? {} : { error: jsonAsValue(run.error) }),
    steps: run.steps.map((step) => ({
      seq: step.seq,
      name: step.name,
      kind: step.kind,
      output: jsonAsValue(step.output),
      attempts: step.attempts,
      startedAt: at(step.startedAt),
      ...(step.finishedAt === null ? {} : { finishedAt: at(step.finishedAt) }),
      ...(step.model === null
        ? {}
        : {
            llm: {
              model: step.model,
              inputTokens: step.tokensIn ?? 0,
              outputTokens: step.tokensOut ?? 0,
              ...(step.costUsd === null ? {} : { costUsd: step.costUsd }),
            },
          }),
    })),
    attempts: run.attempts.map((attempt) => ({
      seq: attempt.seq,
      failure: attempt.failure,
      error: jsonAsValue(attempt.error),
      startedAt: at(attempt.startedAt),
      finishedAt: at(attempt.finishedAt),
    })),
    ...(run.task === null
      ? {}
      : {
          task: {
            queue: run.task.queue,
            runAfter: at(run.task.runAfter),
            attempt: run.task.attempt,
            stepFailures: run.task.stepFailures,
            ...(run.task.leaseExpiresAt === null
              ? {}
              : { leaseExpiresAt: at(run.task.leaseExpiresAt) }),
          },
        }),
    ...(run.wait === null
      ? {}
      : {
          wait: {
            kind: run.wait.kind,
            wakeAt: at(run.wait.wakeAt),
            ...(run.wait.eventName === null ? {} : { eventName: run.wait.eventName }),
          },
        }),
  };
}
