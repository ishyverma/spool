import { setTimeout as pause } from "node:timers/promises";
import postgres from "postgres";
import { DatabaseUnavailableError } from "../../src/domain/errors.js";

/** Errors a client sees when Postgres drops its connection, and nothing else. */
const CONNECTION_LOSS = new Set([
  "57P01", // admin_shutdown: pg_terminate_backend
  "08006", // connection_failure
  "08003", // connection_does_not_exist
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "ECONNRESET",
  "EPIPE",
]);

export function isConnectionLoss(error: unknown): boolean {
  // Services report a lost connection as this typed error; store calls surface it raw.
  if (error instanceof DatabaseUnavailableError) return true;
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    CONNECTION_LOSS.has(error.code)
  );
}

/** A pool whose connections the killer below may terminate at any moment. */
export function victimPool(url: string, max: number): postgres.Sql {
  return postgres(url, { max, connection: { application_name: "chaos-victim" } });
}

/**
 * Terminates one random victim connection every `everyMs` until stopped, so statements
 * and transactions fail mid-flight, including after commit but before the client hears
 * back. One at a time keeps the pool able to make progress between faults. Pacing a fault
 * injector is the one legitimate use of a timer in these tests.
 */
export function startBackendKiller(url: string, everyMs: number) {
  const admin = postgres(url, { max: 1 });
  const stopping = new AbortController();
  let kills = 0;
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      const rows = await admin`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'chaos-victim'
        ORDER BY random() LIMIT 1`;
      kills += rows.length;
      await pause(everyMs);
    }
  })();
  return {
    async stop(): Promise<number> {
      stopping.abort();
      await loop;
      await admin.end();
      return kills;
    },
  };
}

/**
 * Retries `work` while the only failure is a lost connection, as a client would. Any
 * other error is real and propagates. Bounded so a broken system fails the test.
 */
export async function retryOnConnectionLoss<T>(work: () => Promise<T>, attempts = 200): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!isConnectionLoss(error) || attempt >= attempts) throw error;
    }
  }
}
