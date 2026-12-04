import type { Logger } from "pino";
import type { Sql } from "postgres";
import { removeWatch, renewWatches } from "../store/watches.js";

/** How long a watch lasts unless renewed, and how often this engine renews its own. */
export const WATCH_TTL_MS = 30_000;
export const WATCH_RENEW_MS = 10_000;

/**
 * The runs this engine's event streams follow, kept in run_watches so every engine knows
 * whose tokens to forward (D114). Counted per run, so two viewers of one run on this engine
 * share a row, which goes when the last of them leaves.
 */
export class RunWatches {
  readonly #viewers = new Map<string, number>();

  constructor(
    private readonly sql: Sql,
    readonly engineId: string,
    private readonly logger: Logger,
  ) {}

  /** Starts following a run; resolves once the watch is recorded. Returns the release. */
  async watch(runId: string): Promise<() => void> {
    this.#viewers.set(runId, (this.#viewers.get(runId) ?? 0) + 1);
    await renewWatches(this.sql, this.engineId, [runId], WATCH_TTL_MS);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#viewers.get(runId) ?? 1) - 1;
      if (left > 0) {
        this.#viewers.set(runId, left);
        return;
      }
      this.#viewers.delete(runId);
      void removeWatch(this.sql, this.engineId, runId).catch((error: unknown) => {
        // It expires on its own within the TTL.
        this.logger.debug({ err: error, runId }, "could not remove a run watch");
      });
    };
  }

  /** Renews every watch this engine holds, in one statement. */
  renew(): Promise<void> {
    return renewWatches(this.sql, this.engineId, [...this.#viewers.keys()], WATCH_TTL_MS);
  }
}
