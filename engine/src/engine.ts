import type { Logger } from "pino";
import postgres from "postgres";
import type { Config } from "./config.js";
import { startQueueDepthMonitor } from "./loops/queue-depth.js";
import { startReaper } from "./loops/reaper.js";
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
  await applyMigrations(config.databaseUrl);
  const sql = postgres(config.databaseUrl, {
    max: config.dbPoolSize,
    onnotice: () => undefined,
    // Names the engine's sessions in pg_stat_activity for operators.
    connection: { application_name: "spool-engine" },
  });
  const admission = new AdmissionControl(config);
  const metrics = createMetrics();

  try {
    const monitor = await startQueueDepthMonitor({
      sql,
      admission,
      intervalMs: QUEUE_DEPTH_INTERVAL_MS,
      logger,
    });
    // Every replica reaps; SKIP LOCKED keeps them from releasing a task twice.
    const reaper = startReaper({ sql, intervalMs: config.reaperIntervalMs, metrics, logger });
    try {
      const server = await startServer({ ...config, sql, logger, admission, metrics });
      return {
        url: server.url,
        async stop() {
          // Requests first, so nothing claims or completes while the loops wind down.
          await server.close();
          await reaper.stop();
          await monitor.stop();
          await sql.end();
        },
      };
    } catch (error) {
      await reaper.stop();
      await monitor.stop();
      throw error;
    }
  } catch (error) {
    await sql.end();
    throw error;
  }
}
