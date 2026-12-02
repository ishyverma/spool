import type { JsonValue } from "@bufbuild/protobuf";
import { NonRetryableError } from "./errors.js";

/**
 * The value as the journal will store it: what JSON.stringify keeps, with `undefined`
 * becoming null. A step returns this form on its first run too, so the code after it
 * sees the same value whether the step ran or was replayed (a Date is a string both
 * times, not a Date once and a string after a crash).
 */
export function toStoredJson(value: unknown, what: string): JsonValue {
  let text: string | undefined;
  try {
    // The standard typings say string, but undefined, functions, symbols and objects whose
    // toJSON returns undefined all stringify to undefined.
    text = (JSON.stringify as (value: unknown) => string | undefined)(value);
  } catch (error) {
    // A bug in the step, such as a BigInt or a cycle: running it again would not help.
    throw new NonRetryableError(`${what} cannot be stored as JSON`, { cause: error });
  }
  if (text === undefined) return null;
  // JSON.parse returns `any`; the text was produced by JSON.stringify, so it is JSON.
  return JSON.parse(text) as JsonValue;
}
