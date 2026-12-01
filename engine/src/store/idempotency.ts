import type { JsonValue } from "../domain/json.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

export interface IdempotencyKey {
  readonly tenantId: string;
  readonly workflow: string;
  readonly key: string;
  readonly input: JsonValue;
}

export type KeyClaim =
  | { readonly kind: "claimed"; readonly runId: string }
  | { readonly kind: "existing"; readonly runId: string; readonly sameInput: boolean };

/**
 * Claims a run-level idempotency key, or reports the run that already holds it. The
 * primary key decides the race, not this code: a concurrent insert of the same key waits
 * for the first transaction and then does nothing. Inputs are hashed as jsonb text, which
 * Postgres normalises, so object key order does not matter.
 *
 * Must run inside the transaction that creates the run, so a failed trigger frees the key.
 */
export async function claimIdempotencyKey(
  tx: Queryable,
  { tenantId, workflow, key, input }: IdempotencyKey,
): Promise<KeyClaim> {
  const inputHash = tx`sha256(convert_to(${jsonb(input)}::text::jsonb::text, 'UTF8'))`;

  const [claimed] = await tx<{ runId: string }[]>`
    INSERT INTO idempotency_keys (tenant_id, workflow, key, run_id, input_hash)
    VALUES (${tenantId}, ${workflow}, ${key}, uuidv7(), ${inputHash})
    ON CONFLICT (tenant_id, workflow, key) DO NOTHING
    RETURNING run_id AS "runId"`;
  if (claimed !== undefined) return { kind: "claimed", runId: claimed.runId };

  // Read committed: this statement sees the row of the transaction we waited for.
  const [existing] = await tx<{ runId: string; sameInput: boolean }[]>`
    SELECT run_id AS "runId", input_hash = ${inputHash} AS "sameInput"
    FROM idempotency_keys
    WHERE tenant_id = ${tenantId} AND workflow = ${workflow} AND key = ${key}`;
  if (existing === undefined) {
    throw new Error("idempotency key conflicted but no row was found");
  }
  return { kind: "existing", ...existing };
}
