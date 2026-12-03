import type { JsonValue } from "../domain/json.js";
import { statusesThatCanBecome } from "../domain/run-status.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

/**
 * Namespace of the per-event-name advisory locks, in the two-integer lock space, which
 * never overlaps the single-bigint space the migration lock uses.
 */
const EVENT_LOCK_NAMESPACE = 7_365_002;

/**
 * Serialises the transactions that send an event of this name and that start waiting for
 * one, for one tenant, until the transaction ends. Without it the two can commit side by
 * side, each blind to the other (the wait finds no event, the event finds no wait), and
 * the event is missed until the wait times out. Different names may share a lock (a hash
 * collision), which only serialises them.
 */
export async function lockEventName(tx: Queryable, tenantId: string, name: string): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(${EVENT_LOCK_NAMESPACE}, hashtext(${tenantId} || chr(1) || ${name}))`;
}

export interface NewEvent {
  readonly tenantId: string;
  readonly name: string;
  readonly payload: JsonValue;
}

/** Keeps an event, so a run that starts waiting for it later still receives it. */
export async function insertEvent(tx: Queryable, event: NewEvent): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO events (tenant_id, name, payload)
    VALUES (${event.tenantId}, ${event.name}, ${jsonb(event.payload)}::text::jsonb)
    RETURNING id::text AS id`;
  if (row === undefined) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

export interface EventQuery {
  readonly runId: string;
  readonly tenantId: string;
  readonly name: string;
  readonly match: JsonValue;
}

/**
 * The oldest event a run may still take for a wait: of this name and tenant, containing
 * `match`, received since the run was created, and not already delivered to it.
 *
 * Plan: Index Scan on events_lookup (tenant_id, name, created_at >= the run's creation) in
 * id order, the containment and the delivery anti-join as filters.
 */
export async function findUndeliveredEvent(
  tx: Queryable,
  query: EventQuery,
): Promise<{ readonly id: string; readonly payload: JsonValue } | undefined> {
  const [row] = await tx<{ id: string; payload: JsonValue }[]>`
    SELECT e.id::text AS id, e.payload
    FROM events e
    WHERE e.tenant_id = ${query.tenantId}
      AND e.name = ${query.name}
      AND e.created_at >= (SELECT created_at FROM runs WHERE id = ${query.runId})
      AND e.payload @> ${jsonb(query.match)}::text::jsonb
      AND NOT EXISTS (
        SELECT 1 FROM event_deliveries d WHERE d.run_id = ${query.runId} AND d.event_id = e.id)
    ORDER BY e.id
    LIMIT 1`;
  return row;
}

/** Records that a run took an event; the primary key refuses a second delivery. */
export async function insertDelivery(tx: Queryable, runId: string, eventId: string): Promise<void> {
  await tx`INSERT INTO event_deliveries (run_id, event_id) VALUES (${runId}, ${eventId}::bigint)`;
}

export interface DeliveredEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly payload: JsonValue;
}

/**
 * Ends every wait the event matches, in one statement: removes the waits, records each
 * wait's step with the event's payload as its output, notes the delivery, moves the runs
 * back to queued and gives each a task. A wait is ended once: the DELETE decides, so a
 * timeout or another event racing for the same wait finds it gone. Returns the resumed
 * run ids.
 *
 * Plan: Index Scan on waits_event (tenant_id, event_name) with the containment as a
 * filter, then primary-key work per matched wait.
 */
export async function resolveWaits(tx: Queryable, event: DeliveredEvent): Promise<string[]> {
  const payload = jsonb(event.payload);
  const rows = await tx<{ runId: string }[]>`
    WITH matched AS (
      DELETE FROM waits
      WHERE kind = 'event' AND tenant_id = ${event.tenantId} AND event_name = ${event.name}
        AND ${payload}::text::jsonb @> match
      RETURNING run_id, seq, step_name, tenant_id, queue, workflow
    ),
    requeued AS (
      UPDATE runs r
      SET status = 'queued', updated_at = now()
      FROM matched m
      WHERE r.id = m.run_id AND r.status = ANY(${statusesThatCanBecome("queued")}::text[])
      RETURNING r.id, r.concurrency_key
    ),
    delivered AS (
      INSERT INTO event_deliveries (run_id, event_id)
      SELECT id, ${event.id}::bigint FROM requeued
    ),
    journaled AS (
      INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, started_at, finished_at)
      SELECT m.run_id, m.seq, m.step_name, 'wait_event', 'succeeded', ${payload}::text::jsonb, 1,
             now(), now()
      FROM matched m JOIN requeued q ON q.id = m.run_id
    )
    INSERT INTO tasks (run_id, queue, tenant_id, workflow, concurrency_key)
    SELECT m.run_id, m.queue, m.tenant_id, m.workflow, q.concurrency_key
    FROM matched m JOIN requeued q ON q.id = m.run_id
    RETURNING run_id AS "runId"`;
  return rows.map((row) => row.runId);
}
