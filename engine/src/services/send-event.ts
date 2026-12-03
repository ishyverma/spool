import type { Sql } from "postgres";
import type { JsonValue } from "../domain/json.js";
import { insertEvent, lockEventName, resolveWaits } from "../store/events.js";
import { withTransaction } from "../store/transaction.js";

export interface SendEventCommand {
  readonly tenantId: string;
  readonly name: string;
  /** A JSON object. */
  readonly payload: JsonValue;
}

export interface SendEventResult {
  readonly eventId: string;
  /** Runs whose wait this event ended now. */
  readonly resumedRunIds: readonly string[];
}

/**
 * Delivers an event (F9). In one transaction under the event name's lock (D84): keeps the
 * event, so a run that starts waiting later still finds it, and ends every wait it matches
 * now, recording each wait's step with the payload and queueing its run.
 */
export async function sendEvent(sql: Sql, command: SendEventCommand): Promise<SendEventResult> {
  return withTransaction(sql, async (tx) => {
    await lockEventName(tx, command.tenantId, command.name);
    const eventId = await insertEvent(tx, command);
    const resumedRunIds = await resolveWaits(tx, { id: eventId, ...command });
    return { eventId, resumedRunIds };
  });
}
