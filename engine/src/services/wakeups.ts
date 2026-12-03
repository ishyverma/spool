interface Waiter {
  readonly wake: () => void;
}

/**
 * Where an engine's idle worker streams wait for work (D95). A notification for a queue,
 * from Postgres LISTEN, wakes the stream on that queue that has waited longest, and only
 * that one: waking every idle stream would send them all to claim the same task, and all
 * but one would find nothing. A stream that claims a full batch passes the wake on, so a
 * burst still spreads. Every wait also ends after the poll interval, so a missed
 * notification costs at most one interval, never a stuck task. Holds no state Postgres
 * lacks: losing it loses only wake-ups (invariant 5).
 */
export class Wakeups {
  readonly #waiting = new Map<string, Set<Waiter>>();

  /**
   * Waits for a notification on `queue`, for at most `timeoutMs`, or until `signal`
   * aborts. Resolves true when woken by a notification, false otherwise.
   */
  wait(queue: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      let waiters = this.#waiting.get(queue);
      if (waiters === undefined) {
        waiters = new Set();
        this.#waiting.set(queue, waiters);
      }
      const queueWaiters = waiters;
      const finish = (woken: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        queueWaiters.delete(waiter);
        if (queueWaiters.size === 0 && this.#waiting.get(queue) === queueWaiters) {
          this.#waiting.delete(queue);
        }
        resolve(woken);
      };
      const waiter: Waiter = {
        wake: () => {
          finish(true);
        },
      };
      const aborted = () => {
        finish(false);
      };
      const timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      if (signal.aborted) {
        finish(false);
        return;
      }
      signal.addEventListener("abort", aborted, { once: true });
      queueWaiters.add(waiter);
    });
  }

  /** Wakes the longest-waiting stream on `queue`; false if none was waiting. */
  notify(queue: string): boolean {
    const waiters = this.#waiting.get(queue);
    // A Set iterates in insertion order: the first is the one that has waited longest.
    const first = waiters?.values().next();
    if (first === undefined || first.done === true) return false;
    first.value.wake();
    return true;
  }

  /** Wakes every waiting stream: after notifications may have been missed (a reconnect). */
  notifyAll(): void {
    for (const waiters of [...this.#waiting.values()]) {
      for (const waiter of [...waiters]) waiter.wake();
    }
  }
}
