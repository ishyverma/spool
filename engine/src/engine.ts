import type { Logger } from "pino";
import postgres from "postgres";
import type { Config } from "./config.js";
import { startQueueDepthMonitor } from "./loops/queue-depth.js";
import { startReaper } from "./loops/reaper.js";
import { startTaskListener } from "./loops/listener.js";
import { startWaker } from "./loops/waker.js";
import { Wakeups } from "./services/wakeups.js";
import { createMetrics } from "./observability/metrics.js";
import { AdmissionControl } from "./services/admission.js";
import { applyMigrations } from "./store/migrate.js";
import { startServer } from "./transport/server.js";

const QUEUE_DEPTH_INTERVAL_MS = 1000;

export interface Engine {
  readonly url: string;
  /** Stops accepting requests, lets in-flight ones finish, stops loops, closes the pool. */
  stop(): Promise<void>;
}

export async function startEngine(config: Config, logger: Logger): Promise<Engine> {
  // Migrations hold a session advisory lock, so they bypass any transaction pooler.
  await applyMigrations(config.directDatabaseUrl);
  const sql = postgres(config.databaseUrl, {
    max: config.dbPoolSize,
    onnotice: () => undefined,
    // Names the engine's sessions in pg_stat_activity for operators.
    connection: { application_name: "spool-engine" },
  });
  const admission = new AdmissionControl(config);
  const metrics = createMetrics();
  const stopping = new AbortController();

  try {
    const monitor = await startQueueDepthMonitor({
      sql,
      admission,
      intervalMs: QUEUE_DEPTH_INTERVAL_MS,
      logger,
    });
    // Every replica reaps; SKIP LOCKED keeps them from releasing a task twice.
    const reaper = startReaper({
      sql,
      intervalMs: config.reaperIntervalMs,
      maxLeaseExpiries: config.maxLeaseExpiries,
      metrics,
      logger,
    });
    // Every replica wakes sleepers too; SKIP LOCKED keeps them from waking a run twice.
    const waker = startWaker({ sql, intervalMs: config.wakerIntervalMs, metrics, logger });
    const wakeups = new Wakeups();
    let listener: Awaited<ReturnType<typeof startTaskListener>> | undefined;
    try {
      // LISTEN needs a session too: it would never hear a notification through a pooler.
      listener = await startTaskListener({
        databaseUrl: config.directDatabaseUrl,
        wakeups,
        logger,
      });
      const server = await startServer({
        ...config,
        sql,
        logger,
        admission,
        metrics,
        wakeups,
        stopping: stopping.signal,
      });
      const listening = listener;
      return {
        url: server.url,
        async stop() {
          // Worker streams stop claiming and end; then requests drain, then the loops stop.
          stopping.abort();
          await server.close();
          await listening.stop();
          await reaper.stop();
          await waker.stop();
          await monitor.stop();
          await sql.end();
        },
      };
    } catch (error) {
      await listener?.stop();
      await reaper.stop();
      await waker.stop();
      await monitor.stop();
      throw error;
    }
  } catch (error) {
    await sql.end();
    throw error;
  }
}
