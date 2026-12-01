import http2 from "node:http2";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { errorBoundary } from "./errors.js";
import { MAX_INPUT_BYTES } from "./run-service.js";
import { registerRunService } from "./run-service.js";

/** Bounds what one request can make the server buffer; leaves room above the input cap. */
const MAX_REQUEST_BYTES = MAX_INPUT_BYTES * 4;

export interface ServerOptions {
  readonly sql: Sql;
  readonly logger: Logger;
  /** An IPv4 address or host name. */
  readonly host: string;
  /** 0 picks a free port. */
  readonly port: number;
}

export interface RunningServer {
  readonly url: string;
  /**
   * Stops accepting connections; Node closes idle client sessions and lets in-flight
   * requests finish. The pool is the caller's.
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
      registerRunService(router, { sql: options.sql });
    },
    interceptors: [errorBoundary(options.logger)],
    readMaxBytes: MAX_REQUEST_BYTES,
  });
  const server = http2.createServer(handler);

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
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}
