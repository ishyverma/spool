import { fromJson, toJson } from "@bufbuild/protobuf";
import { ValueSchema, type Value } from "@bufbuild/protobuf/wkt";
import { z } from "zod";
import { InvalidArgumentError } from "../domain/errors.js";
import { isStorableText, jsonProblem, type JsonValue } from "../domain/json.js";

/** Cap on run inputs and outputs as JSON (D17, D26). */
export const MAX_PAYLOAD_BYTES = 256 * 1024;

export const text = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine(isStorableText, "must not contain NUL or unpaired surrogates");

/** Tenants, workflows, queues and worker ids. */
export const name = text(128);

/** A payload Postgres can store as jsonb (D32). */
export const payload = z.custom<JsonValue>().superRefine((value, context) => {
  const problem = jsonProblem(value, MAX_PAYLOAD_BYTES);
  if (problem !== undefined) context.addIssue({ code: "custom", message: problem });
});

/**
 * A JSON object of at most `maxBytes`: event payloads and the `match` of a wait. protobuf-es
 * decodes a google.protobuf.Struct field to a plain object already; this still rejects
 * what jsonb cannot store, such as NaN from a binary client.
 */
export const jsonObject = (maxBytes: number) =>
  z.custom<JsonValue>().superRefine((value, context) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      context.addIssue({ code: "custom", message: "must be a JSON object" });
      return;
    }
    const problem = jsonProblem(value, maxBytes);
    if (problem !== undefined) context.addIssue({ code: "custom", message: problem });
  });

/**
 * Converts a protobuf Value to plain JSON. Binary clients can send what JSON cannot
 * express (NaN, Infinity, a Value with no kind set), which the conversion rejects by throwing.
 */
export function valueAsJson(value: Value | undefined, field: string): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    return toJson(ValueSchema, value);
  } catch {
    throw new InvalidArgumentError(`${field} is not a valid JSON value`);
  }
}

export function jsonAsValue(value: JsonValue): Value {
  return fromJson(ValueSchema, value);
}

/** Parses or throws InvalidArgumentError naming fields and rules, never the rejected values. */
export function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`);
    throw new InvalidArgumentError(problems.join("; "));
  }
  return parsed.data;
}
