import type { JsonValue } from "../domain/json.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

export interface NewRun {
  /** Set when an idempotency key already reserved the id; otherwise Postgres assigns a UUIDv7. */
  readonly id: string | undefined;
  readonly tenantId: string;
  readonly workflow: string;
  readonly input: JsonValue;
  readonly idempotencyKey: string | undefined;
}

export async function insertRun(tx: Queryable, run: NewRun): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO runs (id, tenant_id, workflow, status, input, idempotency_key)
    VALUES (coalesce(${run.id ?? null}::uuid, uuidv7()), ${run.tenantId}, ${run.workflow},
            'queued', ${jsonb(run.input)}::text::jsonb, ${run.idempotencyKey ?? null})
    RETURNING id`;
  if (row === undefined) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}
