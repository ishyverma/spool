import type { JsonValue } from "../domain/json.js";

/**
 * JSON text for a `${...}::text::jsonb` parameter. Both halves of the cast matter: the
 * driver's json helper sends JSON `null` as SQL NULL (a NOT NULL violation for a valid
 * payload), and a bare `::jsonb` makes the driver JSON-encode this text a second time.
 */
export function jsonb(value: JsonValue): string {
  return JSON.stringify(value);
}
