import { toJson } from "@bufbuild/protobuf";
import { ValueSchema, type Value } from "@bufbuild/protobuf/wkt";
import type { ConnectRouter } from "@connectrpc/connect";
import { RunService, type TriggerRunRequest } from "@spool/proto/spool/v1/runs_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import { InvalidArgumentError } from "../domain/errors.js";
import { isStorableText, jsonProblem, type JsonValue } from "../domain/json.js";
import type { AdmissionControl } from "../services/admission.js";
import { triggerRun, type TriggerRunCommand } from "../services/trigger-run.js";

export const MAX_INPUT_BYTES = 256 * 1024;

const text = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(isStorableText, "must not contain NUL or unpaired surrogates");

const name = text(128);

const triggerRunSchema = z.object({
  tenantId: name,
  workflow: name,
  queue: name.default("default"),
  idempotencyKey: text(255).optional(),
  input: z.custom<JsonValue>().superRefine((value, context) => {
    const problem = jsonProblem(value, MAX_INPUT_BYTES);
    if (problem !== undefined) context.addIssue({ code: "custom", message: problem });
  }),
});

/**
 * Converts the protobuf Value to plain JSON. Binary clients can send what JSON cannot
 * express (NaN, Infinity, a Value with no kind set), which the conversion rejects by throwing.
 */
function inputAsJson(input: Value | undefined): JsonValue | undefined {
  if (input === undefined) return undefined;
  try {
    return toJson(ValueSchema, input);
  } catch {
    throw new InvalidArgumentError("input is not a valid JSON value");
  }
}

function parseTriggerRun(request: TriggerRunRequest): TriggerRunCommand {
  const parsed = triggerRunSchema.safeParse({
    tenantId: request.tenantId,
    workflow: request.workflow,
    queue: request.queue,
    idempotencyKey: request.idempotencyKey,
    input: inputAsJson(request.input),
  });
  if (!parsed.success) {
    // Field names and rule messages only: never echo the rejected values.
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new InvalidArgumentError(problems.join("; "));
  }
  const { idempotencyKey, ...rest } = parsed.data;
  return { ...rest, idempotencyKey };
}

export interface RunServiceDeps {
  readonly sql: Sql;
  readonly admission: AdmissionControl;
  readonly logger: Logger;
}

export function registerRunService(router: ConnectRouter, deps: RunServiceDeps): void {
  router.service(RunService, {
    async triggerRun(request) {
      deps.admission.check();
      const command = parseTriggerRun(request);
      const result = await triggerRun(deps.sql, command);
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
  });
}
