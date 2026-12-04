import http from "node:http";
import http2 from "node:http2";
import net, { type Socket } from "node:net";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import type { AdmissionControl } from "../services/admission.js";
import { requireApiKey } from "./auth.js";
import { errorBoundary } from "./errors.js";
import { detectProtocol } from "./protocol.js";
import { registerLimitsService } from "./limits-service.js";
import { runEventsRoute } from "./run-events.js";
import { registerRunService } from "./run-service.js";
import { MAX_PAYLOAD_BYTES } from "./validation.js";
import { registerWorkerService } from "./worker-service.js";
import type { LlmPrices } from "../domain/llm.js";
import type { TaskNotifier } from "../services/notifier.js";
import type { Wakeups } from "../services/wakeups.js";
import type { RetryPolicy } from "../domain/retry.js";
import type { TokenHub, TokenRelay } from "../services/live-tokens.js";
import type { RunWatches } from "../services/run-watches.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_PROTOCOL_DETECT_TIMEOUT_MS = 10_000;
/** How often a run's event stream looks for a change, and how many streams one engine serves. */
const DEFAULT_EVENT_POLL_INTERVAL_MS = 500;
const DEFAULT_MAX_EVENT_STREAMS = 1000;
/** A connection with no traffic for this long is closed (slow or abandoned clients). */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** Bounds what one request can make the server buffer; leaves room above the payload cap. */
const MAX_REQUEST_BYTES = MAX_PAYLOAD_BYTES * 4;

export interface ServerOptions {
  readonly sql: Sql;
  readonly logger: Logger;
  readonly admission: AdmissionControl;
  readonly metrics: EngineMetrics;
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly apiKey: string;
  /** How long a worker's claim holds a task. */
  readonly leaseMs: number;
  /** How often a worker stream with free slots looks for work when none was found. */
  readonly pollIntervalMs: number;
  /** When a failed step runs again. */
  readonly retry: RetryPolicy;
  /** Aborted at shutdown, before close(): worker streams stop claiming and end. */
  readonly stopping: AbortSignal;
  /** An IPv4 address or host name. */
  readonly host: string;
  /** 0 picks a free port. */
  readonly port: number;
  /** How long close() waits for open requests before cutting the connections. */
  readonly drainTimeoutMs?: number;
  /** How long a new connection may stay silent before it is dropped. */
  readonly protocolDetectTimeoutMs?: number;
  /** How long an open connection may go without traffic before it is closed. Default 60 s. */
  readonly idleTimeoutMs?: number;
  /** TCP connections at once; more are closed on arrival, before any byte is read. */
  readonly maxConnections: number;
  /** Worker streams at once; more are refused with TOO_MANY_STREAMS. */
  readonly maxWorkerStreams: number;
  /** How often a run's event stream (SSE) looks for a change. Default 500 ms. */
  readonly eventPollIntervalMs?: number;
  /** Run event streams (SSE) at once; more are refused with 503. Default 1000. */
  readonly maxEventStreams?: number;
  /** Live ctx.llm tokens (D114); none turns them off. */
  readonly live?: {
    readonly hub: TokenHub;
    readonly watches: RunWatches;
    readonly relay: TokenRelay;
  };
  /** Prices ctx.llm steps. */
  readonly llmPrices: LlmPrices;
  /** Step reports per transaction, and transactions in progress at once. */
  readonly groupCommit: { readonly maxBatch: number; readonly maxFlushes: number };
  /** Where idle worker streams wait for work; fed by the engine's LISTEN connection. */
  readonly wakeups: Wakeups;
  /** Announces claimable tasks to this engine's streams and to other engines (D98). */
  readonly notifier: TaskNotifier;
}

export interface RunningServer {
  readonly url: string;
  /**
   * Stops accepting connections and lets in-flight requests finish. Connections still
   * open after the drain timeout are destroyed, so a client that never reads its response
   * cannot hold shutdown forever. The pool is the caller's.
   */
  close(): Promise<void>;
}

/**
 * Serves the API on one cleartext port for every client: HTTP/1.1 (curl, fetch, webhook
 * senders) and HTTP/2 (gRPC and the bidirectional worker streams). Node only negotiates
 * both on one port with TLS, so the first bytes of each connection pick the server, the
 * same approach as Go's h2c handler.
 */
export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const handler = connectNodeAdapter({
    routes: (router) => {
      registerRunService(router, {
        sql: options.sql,
        admission: options.admission,
        metrics: options.metrics,
        ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
        logger: options.logger,
        notifier: options.notifier,
      });
      registerLimitsService(router, {
        sql: options.sql,
        logger: options.logger,
        notifier: options.notifier,
      });
      registerWorkerService(router, {
        sql: options.sql,
        metrics: options.metrics,
        ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
        logger: options.logger,
        leaseMs: options.leaseMs,
        pollIntervalMs: options.pollIntervalMs,
        retry: options.retry,
        stopping: options.stopping,
        idleTimeoutMs,
        maxWorkerStreams: options.maxWorkerStreams,
        llmPrices: options.llmPrices,
        groupCommit: options.groupCommit,
        wakeups: options.wakeups,
        notifier: options.notifier,
        ...(options.live === undefined ? {} : { relay: options.live.relay }),
      });
    },
    // Outermost first: errors from the key check pass through the boundary untouched.
    interceptors: [errorBoundary(options.logger), requireApiKey(options.apiKey)],
    readMaxBytes: MAX_REQUEST_BYTES,
    // Proto3 JSON omits false, 0 and "" by default; curl users would see `created` vanish.
    jsonOptions: { alwaysEmitImplicit: true },
  });

  const runEvents = runEventsRoute({
    sql: options.sql,
    logger: options.logger,
    apiKey: options.apiKey,
    pollIntervalMs: options.eventPollIntervalMs ?? DEFAULT_EVENT_POLL_INTERVAL_MS,
    maxStreams: options.maxEventStreams ?? DEFAULT_MAX_EVENT_STREAMS,
    stopping: options.stopping,
    ...(options.live === undefined
      ? {}
      : { live: { hub: options.live.hub, watches: options.live.watches } }),
  });
  const serve = withMetricsRoute(
    (request, response) => {
      if (!runEvents(request, response)) handler(request, response);
    },
    options.metrics,
    options.logger,
  );
  // Neither listens: the front server hands each connection to one of them.
  const http1 = http.createServer(serve);
  http1.setTimeout(idleTimeoutMs);
  const drainHttp1 = trackHttp1Requests(http1);
  const http2Server = http2.createServer(serve);
  http2Server.setTimeout(idleTimeoutMs);

  // Sockets, not HTTP/2 sessions: on Node 24, destroying a session after close() does
  // not release its connection, while destroying the socket does.
  const sockets = new Set<Socket>();
  const detectTimeoutMs = options.protocolDetectTimeoutMs ?? DEFAULT_PROTOCOL_DETECT_TIMEOUT_MS;
  const front = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    route(socket, detectTimeoutMs, http1, http2Server);
  });
  // Unauthenticated clients can hold a connection until the detect or idle timeout; the
  // cap keeps them from exhausting file descriptors and memory.
  front.maxConnections = options.maxConnections;

  await new Promise<void>((resolve, reject) => {
    front.once("error", reject);
    front.listen(options.port, options.host, () => {
      front.off("error", reject);
      resolve();
    });
  });
  const address = front.address();
  if (address === null || typeof address === "string") {
    throw new Error("server is not listening on a TCP port");
  }

  return {
    url: `http://${options.host}:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        const cutoff = setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
        front.close((error) => {
          clearTimeout(cutoff);
          if (error === undefined) resolve();
          else reject(error);
        });
        drainHttp1();
        // Never listened, so only its session shutdown matters: idle sessions close now,
        // busy ones after their streams finish.
        http2Server.close();
      }),
  };
}

type Handler = ReturnType<typeof connectNodeAdapter>;

/**
 * Serves `GET /metrics` in the Prometheus text format next to the API, on the same port
 * and without the API key, as Prometheus scrapers expect (D107). The metrics carry no
 * tenant ids or payloads: their labels are queues, workflows, step names, models and
 * reasons. Every other request goes to the API.
 */
function withMetricsRoute(handler: Handler, metrics: EngineMetrics, logger: Logger): Handler {
  return (request, response) => {
    if (request.url !== "/metrics" || request.method !== "GET") {
      handler(request, response);
      return;
    }
    metrics.registry.metrics().then(
      (body) => {
        response.writeHead(200, { "content-type": metrics.registry.contentType });
        response.end(body);
      },
      (error: unknown) => {
        logger.error({ err: error }, "metrics collection failed");
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("metrics collection failed\n");
      },
    );
  };
}

/**
 * Counts in-flight requests per HTTP/1.1 connection. Node's closeIdleConnections() relies
 * on tracking that starts in listen(), which this server never calls, so it does nothing
 * here. Returns the drain step: close idle connections now, and every other one as soon
 * as its last response is sent, telling the client with `Connection: close`.
 */
function trackHttp1Requests(http1: http.Server): () => void {
  const pending = new Map<Socket, Set<http.ServerResponse>>();
  let draining = false;
  const closeWhenDone = (response: http.ServerResponse) => {
    if (!response.headersSent) response.setHeader("connection", "close");
  };
  http1.on("connection", (socket: Socket) => {
    pending.set(socket, new Set());
    socket.once("close", () => pending.delete(socket));
  });
  http1.on("request", (request: http.IncomingMessage, response: http.ServerResponse) => {
    const socket = request.socket;
    const responses = pending.get(socket) ?? new Set();
    pending.set(socket, responses);
    responses.add(response);
    if (draining) closeWhenDone(response);
    response.once("close", () => {
      responses.delete(response);
      if (draining && responses.size === 0) socket.end();
    });
  });
  return () => {
    draining = true;
    for (const [socket, responses] of pending) {
      if (responses.size === 0) socket.end();
      else for (const response of responses) closeWhenDone(response);
    }
  };
}

/** Reads until the first bytes identify the protocol, then hands the socket over intact. */
function route(
  socket: Socket,
  detectTimeoutMs: number,
  http1: http.Server,
  http2Server: http2.Http2Server,
): void {
  let seen = Buffer.alloc(0);
  const onError = () => {
    socket.destroy();
  };
  const onTimeout = () => {
    socket.destroy();
  };
  const onReadable = () => {
    for (let chunk: unknown = socket.read(); chunk !== null; chunk = socket.read()) {
      if (chunk instanceof Buffer) seen = Buffer.concat([seen, chunk]);
    }
    const protocol = detectProtocol(seen);
    if (protocol === "undecided") return;

    socket.off("readable", onReadable);
    socket.off("error", onError);
    socket.off("timeout", onTimeout);
    socket.setTimeout(0);
    // Put the bytes back so the chosen server reads the connection from its first byte.
    socket.unshift(seen);
    (protocol === "http2" ? http2Server : http1).emit("connection", socket);
  };
  socket.setTimeout(detectTimeoutMs);
  socket.on("timeout", onTimeout);
  socket.on("error", onError);
  socket.on("readable", onReadable);
}
