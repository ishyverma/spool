import { z } from "zod";

/**
 * The shapes of the engine's RunService replies (proto3 JSON), checked with Zod. Safe for the
 * browser: the run page parses its event stream's snapshots with them.
 */
export const RUN_STATUSES = [
  "queued",
  "running",
  "sleeping",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

const json = z.json();

export const runSummary = z.object({
  runId: z.string(),
  tenantId: z.string(),
  workflow: z.string(),
  status: z.enum(RUN_STATUSES),
  createdAt: z.string(),
  updatedAt: z.string(),
  idempotencyKey: z.string().optional(),
  concurrencyKey: z.string().optional(),
  queue: z.string().optional(),
  replayOf: z.string().optional(),
  replayFrom: z.number().int().optional(),
});

const runStep = z.object({
  seq: z.number().int(),
  name: z.string(),
  kind: z.string(),
  output: json.optional(),
  attempts: z.number().int(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  llm: z
    .object({
      model: z.string(),
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      costUsd: z.number().optional(),
    })
    .optional(),
});

const stepAttempt = z.object({
  seq: z.number().int(),
  failure: z.number().int(),
  error: json,
  startedAt: z.string(),
  finishedAt: z.string(),
});

export const runDetailSchema = z.object({
  run: runSummary,
  input: json,
  output: json.optional(),
  error: json.optional(),
  steps: z.array(runStep),
  attempts: z.array(stepAttempt),
  task: z
    .object({
      queue: z.string(),
      runAfter: z.string(),
      attempt: z.number().int(),
      stepFailures: z.number().int(),
      leaseExpiresAt: z.string().optional(),
    })
    .optional(),
  wait: z
    .object({
      kind: z.string(),
      wakeAt: z.string().optional(),
      eventName: z.string().optional(),
    })
    .optional(),
});

export type RunSummary = z.infer<typeof runSummary>;
export type RunStep = z.infer<typeof runStep>;
export type StepAttempt = z.infer<typeof stepAttempt>;
export type RunDetail = z.infer<typeof runDetailSchema>;
