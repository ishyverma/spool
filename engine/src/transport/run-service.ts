import type { ConnectRouter } from "@connectrpc/connect";
import { RunService, type TriggerRunRequest } from "@spool/proto/spool/v1/runs_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import { RUN_STATUSES } from "../domain/run-status.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import type { AdmissionControl } from "../services/admission.js";
import { cancelRun } from "../services/cancel-run.js";
import { replayRun } from "../services/replay-run.js";
import { MAX_STEPS_PER_RUN } from "../domain/journal.js";
import { findRuns, getRun } from "../services/query-runs.js";
import { detail, summary } from "./run-messages.js";
import { MAX_RUNS_PAGE } from "../store/run-views.js";
import type { TaskNotifier } from "../services/notifier.js";
import { sendEvent } from "../services/send-event.js";
import { triggerRun, type TriggerRunCommand } from "../services/trigger-run.js";
import {
  jsonObject,
  MAX_PAYLOAD_BYTES,
  name,
  parseOrThrow,
  payload,
  text,
  valueAsJson,
} from "./validation.js";

const triggerRunSchema = z.object({
  tenantId: name,
  workflow: name,
  queue: name.default("default"),
  idempotencyKey: text(255).optional(),
  concurrencyKey: name.optional(),
  input: payload,
});

const sendEventSchema = z.object({
  tenantId: name,
  name,
  payload: jsonObject(MAX_PAYLOAD_BYTES),
});

const listRunsSchema = z.object({
  tenantId: name.optional(),
  workflow: name.optional(),
  status: z.enum(RUN_STATUSES).optional(),
  pageSize: z.number().int().min(1).max(MAX_RUNS_PAGE).default(50),
  pageToken: z.uuid().optional(),
});

const runIdSchema = z.object({ runId: z.uuid() });

const replayRunSchema = z.object({
  runId: z.uuid(),
  fromSeq: z.number().int().min(0).max(MAX_STEPS_PER_RUN),
  queue: name.optional(),
  idempotencyKey: text(255).optional(),
});

function parseTriggerRun(request: TriggerRunRequest): TriggerRunCommand {
  const { idempotencyKey, concurrencyKey, ...rest } = parseOrThrow(triggerRunSchema, {
    tenantId: request.tenantId,
    workflow: request.workflow,
    queue: request.queue,
    idempotencyKey: request.idempotencyKey,
    concurrencyKey: request.concurrencyKey,
    input: valueAsJson(request.input, "input"),
  });
  return { ...rest, idempotencyKey, concurrencyKey };
}

export interface RunServiceDeps {
  readonly sql: Sql;
  readonly admission: AdmissionControl;
  readonly metrics: EngineMetrics;
  /** Writes a cancelled run's root span; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly logger: Logger;
  /** Wakes idle worker streams for new runs and resumed waits. */
  readonly notifier: TaskNotifier;
}

export function registerRunService(router: ConnectRouter, deps: RunServiceDeps): void {
  router.service(RunService, {
    async triggerRun(request) {
      const command = parseTriggerRun(request);
      // After parsing: a full queue sheds by tenant (D102).
      deps.admission.check(command.tenantId);
      const result = await triggerRun(deps.sql, command);
      // After the commit: the run's task is visible to whoever is woken.
      if (result.created) deps.notifier.claimable(command.queue);
      // Identifiers only: payloads are not logged by default.
      deps.logger.debug(
        {
          runId: result.runId,
          tenantId: command.tenantId,
          workflow: command.workflow,
          created: result.created,
        },
        "run triggered",
      );
      return { runId: result.runId, created: result.created };
    },
    async sendEvent(request) {
      const command = parseOrThrow(sendEventSchema, {
        tenantId: request.tenantId,
        name: request.name,
        payload: request.payload,
      });
      const result = await sendEvent(deps.sql, command);
      if (result.resumedRunIds.length > 0) deps.notifier.claimableAnywhere();
      deps.logger.debug(
        {
          eventId: result.eventId,
          tenantId: command.tenantId,
          event: command.name,
          resumed: result.resumedRunIds.length,
        },
        "event received",
      );
      return { eventId: BigInt(result.eventId), resumed: result.resumedRunIds.length };
    },
    async listRuns(request) {
      const { pageSize, pageToken, tenantId, workflow, status } = parseOrThrow(listRunsSchema, {
        tenantId: request.tenantId,
        workflow: request.workflow,
        status: request.status,
        pageSize: request.pageSize,
        pageToken: request.pageToken,
      });
      const page = await findRuns(deps.sql, {
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(workflow === undefined ? {} : { workflow }),
        ...(status === undefined ? {} : { status }),
        ...(pageToken === undefined ? {} : { before: pageToken }),
        limit: pageSize,
      });
      const last = page.runs.at(-1);
      return {
        runs: page.runs.map(summary),
        ...(page.more && last !== undefined ? { nextPageToken: last.id } : {}),
      };
    },
    async getRun(request) {
      const { runId } = parseOrThrow(runIdSchema, { runId: request.runId });
      return detail(await getRun(deps.sql, runId));
    },
    async cancelRun(request) {
      const { runId } = parseOrThrow(runIdSchema, { runId: request.runId });
      const result = await cancelRun(
        {
          ...deps,
          // A freed slot under a concurrency limit can make the run's queue claimable.
          slotFreed: (queue) => {
            deps.notifier.claimable(queue);
          },
        },
        runId,
      );
      deps.logger.info({ runId, cancelled: result.cancelled, status: result.status }, "cancel");
      return result;
    },
    async replayRun(request) {
      const command = parseOrThrow(replayRunSchema, {
        runId: request.runId,
        fromSeq: request.fromSeq,
        queue: request.queue,
        idempotencyKey: request.idempotencyKey,
      });
      // A replay adds work to the queue like a trigger, so admission applies to it too.
      const result = await replayRun(
        deps.sql,
        {
          runId: command.runId,
          fromSeq: command.fromSeq,
          queue: command.queue,
          idempotencyKey: command.idempotencyKey,
        },
        (tenantId) => {
          deps.admission.check(tenantId);
        },
      );
      if (result.created) deps.notifier.claimable(result.queue);
      deps.logger.info(
        { runId: result.runId, replayOf: command.runId, fromSeq: command.fromSeq },
        "run replayed",
      );
      return { runId: result.runId, created: result.created };
    },
  });
}
