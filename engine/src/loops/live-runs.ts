import type { Logger } from "pino";
import type { Sql } from "postgres";
import type { TokenRelay } from "../services/live-tokens.js";
import { WATCH_RENEW_MS, type RunWatches } from "../services/run-watches.js";
import { deleteExpiredWatches, watchedRuns } from "../store/watches.js";
import { every } from "./every.js";

/** How often each engine learns which runs are followed anywhere, by default. */
const WATCHED_REFRESH_MS = 1000;

export interface LiveRunsLoop {
  stop(): Promise<void>;
}

/**
 * Keeps live token forwarding current (D114): each second, which runs any engine follows,
 * so this engine's relay forwards their tokens and drops the rest; and every ten seconds,
 * renews this engine's own watches and removes long-expired ones.
 */
export function startLiveRuns(options: {
  readonly sql: Sql;
  readonly relay: TokenRelay;
  readonly watches: RunWatches;
  readonly logger: Logger;
  /** How often to read the watched runs; tests shorten it. */
  readonly refreshMs?: number;
}): LiveRunsLoop {
  const { sql, relay, watches, logger } = options;
  const watched = every(
    options.refreshMs ?? WATCHED_REFRESH_MS,
    async () => {
      relay.setWatched(await watchedRuns(sql));
    },
    (error) => {
      logger.warn({ err: error }, "could not read the watched runs; keeping the last set");
    },
  );
  const renewing = every(
    WATCH_RENEW_MS,
    async () => {
      await watches.renew();
      await deleteExpiredWatches(sql);
    },
    (error) => {
      logger.warn({ err: error }, "could not renew run watches; retrying");
    },
  );
  return {
    async stop() {
      await Promise.all([watched.stop(), renewing.stop()]);
    },
  };
}
