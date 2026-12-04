import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import postgres from "postgres";
import type { Config } from "./config.js";
import { startQueueDepthMonitor } from "./loops/queue-depth.js";
import { startReaper } from "./loops/reaper.js";
import { startTaskListener } from "./loops/listener.js";
import { startWaker } from "./loops/waker.js";
import { startLiveRuns } from "./loops/live-runs.js";
import { parseTokenPayload, TokenHub, TokenRelay } from "./services/live-tokens.js";
import { RunWatches } from "./services/run-watches.js";
import { TaskNotifier } from "./services/notifier.js";
import { Wakeups } from "./services/wakeups.js";
import { collectProcessMetrics, createMetrics } from "./observability/metrics.js";
import { createOtlpRunTracer } from "./observability/tracing.js";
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
  collectProcessMetrics(metrics);
  const stopping = new AbortController();

  // One per process: tells engine replicas apart in traces and run watches.
  const engineId = randomUUID();
  const tracer =
    config.otlpTracesUrl === undefined
      ? undefined
      : createOtlpRunTracer(config.otlpTracesUrl, engineId);
  const withTracer = tracer === undefined ? {} : { tracer };

  // Started in order and stopped in reverse; whatever started before a failure is stopped.
  // The tracer stops last, so spans written while everything else drains are exported.
  const stops: (() => Promise<void>)[] = [
    async () => {
      await tracer?.shutdown();
    },
    async () => sql.end(),
  ];
  const stopAll = async () => {
    for (const stop of stops.toReversed()) await stop();
  };
  try {
    const monitor = await startQueueDepthMonitor({
      sql,
      admission,
      metrics,
      intervalMs: QUEUE_DEPTH_INTERVAL_MS,
      logger,
    });
    stops.push(() => monitor.stop());
    // LISTEN needs a session: it would never hear a notification through a pooler.
    const wakeups = new Wakeups();
    const hub = new TokenHub();
    const listener = await startTaskListener({
      databaseUrl: config.directDatabaseUrl,
      wakeups,
      logger,
      onTokens: (payload) => {
        const tokens = parseTokenPayload(payload);
        if (tokens !== undefined) hub.deliver(tokens);
      },
    });
    stops.push(() => listener.stop());
    const live = {
      hub,
      watches: new RunWatches(sql, engineId, logger),
      relay: new TokenRelay((payload) => listener.publishTokens(payload), logger),
    };
    const liveRuns = startLiveRuns({ sql, relay: live.relay, watches: live.watches, logger });
    stops.push(() => liveRuns.stop());
    const notifier = new TaskNotifier(wakeups, (payload) => listener.publish(payload), logger);
    // Every replica reaps; SKIP LOCKED keeps them from releasing a task twice.
    const reaper = startReaper({
      sql,
      intervalMs: config.reaperIntervalMs,
      maxLeaseExpiries: config.maxLeaseExpiries,
      metrics,
      ...withTracer,
      logger,
      onClaimable: () => {
        notifier.claimableAnywhere();
      },
    });
    stops.push(() => reaper.stop());
    // Every replica wakes sleepers too; SKIP LOCKED keeps them from waking a run twice.
    const waker = startWaker({
      sql,
      intervalMs: config.wakerIntervalMs,
      metrics,
      logger,
      onClaimable: () => {
        notifier.claimableAnywhere();
      },
    });
    stops.push(() => waker.stop());
    const server = await startServer({
      ...config,
      sql,
      logger,
      admission,
      metrics,
      ...withTracer,
      live,
      wakeups,
      notifier,
      stopping: stopping.signal,
    });
    return {
      url: server.url,
      async stop() {
        // Worker streams stop claiming and end; then requests drain, then the loops stop.
        stopping.abort();
        await server.close();
        await stopAll();
      },
    };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
