import type { ConnectRouter } from "@connectrpc/connect";
import { RunService, type TriggerRunRequest } from "@spool/proto/spool/v1/runs_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import type { AdmissionControl } from "../services/admission.js";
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
  });
}
