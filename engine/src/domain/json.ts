export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Deep enough for real payloads, and safely below what every client can send: protobuf-es
 * stops decoding binary google.protobuf.Value nesting at 49 levels.
 */
export const MAX_JSON_DEPTH = 32;

/** Text Postgres can store: no NUL (text and jsonb reject it) and valid UTF-16 (no lone surrogates). */
export function isStorableText(text: string): boolean {
  return !text.includes("\u0000") && text.isWellFormed();
}

/**
 * Explains why `value` cannot be stored as a jsonb payload, or returns undefined when it
 * can. Iterative, so hostile nesting cannot overflow the stack. Messages never include
 * the content, which may be sensitive.
 */
export function jsonProblem(value: unknown, maxBytes: number): string | undefined {
  if (value === undefined) return "is required";
  const pending: { readonly value: unknown; readonly depth: number }[] = [{ value, depth: 0 }];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { value: current, depth } = item;
    if (current === null || typeof current === "boolean") continue;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return "must not contain NaN or Infinity";
      continue;
    }
    if (typeof current === "string") {
      if (!isStorableText(current)) return "must not contain NUL or unpaired surrogates";
      continue;
    }
    if (typeof current !== "object") return `must not contain a ${typeof current}`;
    if (depth >= MAX_JSON_DEPTH)
      return `must not be nested more than ${String(MAX_JSON_DEPTH)} deep`;
    if (Array.isArray(current)) {
      for (const inner of current) pending.push({ value: inner, depth: depth + 1 });
      continue;
    }
    if (Object.getPrototypeOf(current) !== Object.prototype)
      return "must contain only plain objects";
    for (const [key, inner] of Object.entries(current)) {
      if (!isStorableText(key)) return "must not contain NUL or unpaired surrogates";
      pending.push({ value: inner, depth: depth + 1 });
    }
  }
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) {
    return `must be at most ${String(maxBytes)} bytes as JSON`;
  }
  return undefined;
}
