import type { Logger } from "pino";
import type { Wakeups } from "./wakeups.js";

/** The payload that means "work may be claimable on any queue": no queue name is empty. */
export const ANY_QUEUE = "";

/**
 * Tells idle worker streams that tasks became claimable (D98). The engine that made them
 * claimable wakes one of its own streams at once, in process, and tells the other engines
 * with a NOTIFY of its own, after the data has committed, never inside the transaction
 * that wrote it: Postgres serialises every notifying commit on one database-wide lock held
 * until the commit is flushed, which at a few hundred triggers a second queued every commit
 * behind the disk (measured in the soak). A NOTIFY-only statement writes no data, so its
 * commit waits for no flush.
 *
 * Bursts fold: per payload, one NOTIFY is in flight and at most one more is owed. A failed
 * NOTIFY is logged and dropped: every stream still polls, so it costs at most one poll
 * interval, never a task.
 */
export class TaskNotifier {
  readonly #inFlight = new Set<string>();
  readonly #owed = new Set<string>();

  constructor(
    private readonly wakeups: Wakeups,
    private readonly publish: (payload: string) => Promise<void>,
    private readonly logger: Logger,
  ) {}

  /** Tasks on `queue` became claimable now. */
  claimable(queue: string): void {
    this.wakeups.notify(queue);
    this.#send(queue);
  }

  /** Tasks on queues not known here became claimable (released leases, woken runs). */
  claimableAnywhere(): void {
    this.wakeups.notifyAll();
    this.#send(ANY_QUEUE);
  }

  #send(payload: string): void {
    if (this.#inFlight.has(payload)) {
      this.#owed.add(payload);
      return;
    }
    this.#inFlight.add(payload);
    void this.publish(payload)
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "could not notify other engines; they will poll");
      })
      .finally(() => {
        this.#inFlight.delete(payload);
        if (this.#owed.delete(payload)) this.#send(payload);
      });
  }
}
