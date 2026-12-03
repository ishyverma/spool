import type { Logger } from "pino";
import postgres from "postgres";
import { ANY_QUEUE } from "../services/notifier.js";
import type { Wakeups } from "../services/wakeups.js";

/** The channel claimable tasks are announced on: a queue name, or ANY_QUEUE (D98). */
export const TASKS_CHANNEL = "spool_tasks";

export interface TaskListener {
  /**
   * Sends a notification to every engine, this one included: a queue name, or ANY_QUEUE.
   * Its own autocommitted statement, so it never holds the notify lock across a data
   * commit's flush (D98).
   */
  publish(payload: string): Promise<void>;
  /** Stops listening and closes the dedicated connection. */
  stop(): Promise<void>;
}

/**
 * Listens for claimable tasks on one dedicated connection per engine (PRD: LISTEN needs a
 * session, so it cannot share the pool or go through transaction pooling) and wakes an idle
 * stream on the notified queue, or every idle stream for ANY_QUEUE; also publishes this
 * engine's announcements, from the same direct connection. The driver reconnects and listens again after the
 * connection drops; notifications sent meanwhile are lost, so every idle stream is woken
 * then, and each still polls on its own interval in any case.
 */
export async function startTaskListener(options: {
  readonly databaseUrl: string;
  readonly wakeups: Wakeups;
  readonly logger: Logger;
}): Promise<TaskListener> {
  const { wakeups, logger } = options;
  const sql = postgres(options.databaseUrl, {
    max: 1,
    onnotice: () => undefined,
    connection: { application_name: "spool-listen" },
  });
  let listens = 0;
  try {
    const subscription = await sql.listen(
      TASKS_CHANNEL,
      (payload) => {
        if (payload === ANY_QUEUE) wakeups.notifyAll();
        else wakeups.notify(payload);
      },
      () => {
        listens += 1;
        if (listens > 1) {
          logger.info("listening for tasks again after a reconnect; waking every idle stream");
        }
        wakeups.notifyAll();
      },
    );
    return {
      async publish(payload) {
        await sql.notify(TASKS_CHANNEL, payload);
      },
      async stop() {
        await subscription.unlisten();
        await sql.end();
      },
    };
  } catch (error) {
    await sql.end();
    throw error;
  }
}
