import { toJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import type { ConnectRouter } from "@connectrpc/connect";
import { RunService, type TriggerRunRequest } from "@spool/proto/spool/v1/runs_pb";
import type { Sql } from "postgres";
import { z } from "zod";
import { InvalidArgumentError } from "../domain/errors.js";
import type { JsonValue } from "../domain/json.js";
import { triggerRun, type TriggerRunCommand } from "../services/trigger-run.js";

export const MAX_INPUT_BYTES = 256 * 1024;

const name = z.string().min(1).max(128);

const triggerRunSchema = z.object({
  tenantId: name,
  workflow: name,
  queue: name.default("default"),
  idempotencyKey: z.string().min(1).max(255).optional(),
  input: z
    .custom<JsonValue>((value) => value !== undefined, "is required")
    .refine(
      (value) => Buffer.byteLength(JSON.stringify(value)) <= MAX_INPUT_BYTES,
      `must be at most ${String(MAX_INPUT_BYTES)} bytes as JSON`,
    ),
});

function parseTriggerRun(request: TriggerRunRequest): TriggerRunCommand {
  const parsed = triggerRunSchema.safeParse({
    tenantId: request.tenantId,
    workflow: request.workflow,
    queue: request.queue,
    idempotencyKey: request.idempotencyKey,
    input: request.input === undefined ? undefined : toJson(ValueSchema, request.input),
  });
  if (!parsed.success) {
    // Field names and rule messages only: never echo the rejected values.
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new InvalidArgumentError(problems.join("; "));
  }
  const { idempotencyKey, ...rest } = parsed.data;
  return { ...rest, idempotencyKey };
}

export function registerRunService(router: ConnectRouter, deps: { readonly sql: Sql }): void {
  router.service(RunService, {
    async triggerRun(request) {
      const result = await triggerRun(deps.sql, parseTriggerRun(request));
      return { runId: result.runId, created: result.created };
    },
  });
}
