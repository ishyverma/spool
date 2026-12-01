import http2 from "node:http2";
import type { Socket } from "node:net";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import type { AdmissionControl } from "../services/admission.js";
import { requireApiKey } from "./auth.js";
import { errorBoundary } from "./errors.js";
import { MAX_INPUT_BYTES, registerRunService } from "./run-service.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

/** Bounds what one request can make the server buffer; leaves room above the input cap. */
const MAX_REQUEST_BYTES = MAX_INPUT_BYTES * 4;

export interface ServerOptions {
  readonly sql: Sql;
  readonly logger: Logger;
  readonly admission: AdmissionControl;
  readonly apiKey: string;
  /** An IPv4 address or host name. */
  readonly host: string;
  /** 0 picks a free port. */
  readonly port: number;
  /** How long close() waits for open streams before cutting the connections. */
  readonly drainTimeoutMs?: number;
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
 * Serves the API over cleartext HTTP/2, which gRPC and bidirectional streams need. curl
 * reaches it with `--http2-prior-knowledge`.
 */
export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const handler = connectNodeAdapter({
    routes: (router) => {
      registerRunService(router, { sql: options.sql, admission: options.admission });
    },
    // Outermost first: errors from the key check pass through the boundary untouched.
    interceptors: [errorBoundary(options.logger), requireApiKey(options.apiKey)],
    readMaxBytes: MAX_REQUEST_BYTES,
    // Proto3 JSON omits false, 0 and "" by default; curl users would see `created` vanish.
    jsonOptions: { alwaysEmitImplicit: true },
  });
  const server = http2.createServer(handler);
  // Sockets, not HTTP/2 sessions: on Node 24, destroying a session after server.close()
  // does not release its connection, while destroying the socket does.
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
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
        server.close((error) => {
          clearTimeout(cutoff);
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}
