import { setTimeout as delay } from "node:timers/promises";

export interface RepeatingTask {
  /** Cancels the pending wait and resolves once the loop has exited. */
  stop(): Promise<void>;
}

/**
 * Runs `tick` every `intervalMs`, counted from the end of the previous tick so slow ticks
 * never overlap, until stop() is called. A tick that throws is passed to `onError` and the
 * loop goes on: every loop here retries on its next tick.
 */
export function every(
  intervalMs: number,
  tick: () => Promise<unknown>,
  onError: (error: unknown) => void,
): RepeatingTask {
  const stopping = new AbortController();
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      try {
        await delay(intervalMs, undefined, { signal: stopping.signal });
      } catch {
        return; // Aborted while waiting: stop() was called.
      }
      try {
        await tick();
      } catch (error) {
        onError(error);
      }
    }
  })();
  return {
    async stop() {
      stopping.abort();
      await loop;
    },
  };
}
