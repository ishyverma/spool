import type { connectNodeAdapter } from "@connectrpc/connect-node";
import { create, toJson } from "@bufbuild/protobuf";
import { GetRunResponseSchema } from "@spool/proto/spool/v1/runs_pb";
import type { Logger } from "pino";
import type { Sql } from "postgres";
import { z } from "zod";
import { RunNotFoundError } from "../domain/errors.js";
import type { TokenHub } from "../services/live-tokens.js";
import type { RunWatches } from "../services/run-watches.js";
import { watchRun } from "../services/watch-run.js";
import { bearerCheck } from "./auth.js";
import { detail } from "./run-messages.js";

/** A comment line this often keeps the connection busy, under the server's idle timeout. */
const PING_INTERVAL_MS = 15_000;

const PATH = /^\/v1\/runs\/([^/?]+)\/events(?:\?.*)?$/;

/** The requests and responses the API's Connect handler takes, HTTP/1.1 or HTTP/2. */
type Request = Parameters<ReturnType<typeof connectNodeAdapter>>[0];
type Response = Parameters<ReturnType<typeof connectNodeAdapter>>[1];

/** The calls this needs on a response; end's overloads differ between HTTP/1.1 and HTTP/2. */
interface Sink {
  head(status: number, headers: Record<string, string>): void;
  write(text: string): void;
  end(text?: string): void;
}

function sinkOf(response: Response): Sink {
  return {
    head: (status, headers) => {
      response.writeHead(status, headers);
    },
    write: (text) => {
      response.write(text);
    },
    end: (text) => {
      if (text !== undefined) response.write(text);
      response.end();
    },
  };
}

export interface RunEventsOptions {
  readonly sql: Sql;
  readonly logger: Logger;
  readonly apiKey: string;
  /** How often each stream looks for a change in its run. */
  readonly pollIntervalMs: number;
  /** Event streams this engine serves at once; more are refused with 503. */
  readonly maxStreams: number;
  /** Aborted at shutdown: every stream ends, so the server can drain. */
  readonly stopping: AbortSignal;
  /** Live ctx.llm tokens (D114): where they arrive, and the watches that ask for them. */
  readonly live?: { readonly hub: TokenHub; readonly watches: RunWatches };
}

/**
 * Serves `GET /v1/runs/{runId}/events` as Server-Sent Events (F15): a `snapshot` event with
 * the run as GetRun returns it (the same JSON), again each time it changes, then `end`
 * once it has finished, and the stream closes. Between snapshots, `token` events carry the
 * text a ctx.llm step is producing, `{"seq":…,"text":…}`, as its worker streams it (D114). Needs the API key in `authorization`, like
 * the API. Returns false for any other path, which the caller serves instead.
 */
export function runEventsRoute(options: RunEventsOptions) {
  const authorized = bearerCheck(options.apiKey);
  let open = 0;

  return (request: Request, response: Response): boolean => {
    const match = PATH.exec(request.url ?? "");
    if (match === null) return false;
    const sink = sinkOf(response);
    const reply = (status: number, message: string) => {
      sink.head(status, { "content-type": "text/plain" });
      sink.end(`${message}\n`);
    };
    if (request.method !== "GET") {
      reply(405, "method not allowed");
      return true;
    }
    if (!authorized(request.headers.authorization)) {
      reply(401, "missing or invalid API key");
      return true;
    }
    const runId = z.uuid().safeParse(decodeURIComponent(match[1] ?? ""));
    if (!runId.success) {
      reply(400, "the run id must be a UUID");
      return true;
    }
    if (open >= options.maxStreams) {
      reply(503, "too many event streams on this engine");
      return true;
    }
    open++;
    void stream(runId.data, request, sink, options).finally(() => {
      open--;
    });
    return true;
  };
}

async function stream(
  runId: string,
  request: Request,
  response: Sink,
  options: RunEventsOptions,
): Promise<void> {
  const done = new AbortController();
  const stop = () => {
    done.abort();
  };
  request.once("close", stop);
  options.stopping.addEventListener("abort", stop, { once: true });
  const ping = setInterval(() => {
    response.write(": ping\n\n");
  }, PING_INTERVAL_MS);
  let started = false;
  let unsubscribe: (() => void) | undefined;
  let unwatch: (() => void) | undefined;
  try {
    for await (const run of watchRun(options.sql, runId, {
      intervalMs: options.pollIntervalMs,
      signal: done.signal,
    })) {
      if (!started) {
        started = true;
        response.head(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          // Tells proxies such as nginx not to buffer the stream.
          "x-accel-buffering": "no",
        });
      }
      const json = toJson(GetRunResponseSchema, create(GetRunResponseSchema, detail(run)), {
        alwaysEmitImplicit: true,
      });
      response.write(`event: snapshot\ndata: ${JSON.stringify(json)}\n\n`);
      if (options.live !== undefined && unwatch === undefined && !done.signal.aborted) {
        // After the first snapshot: the run exists, and the stream is open to write to.
        unsubscribe = options.live.hub.subscribe(runId, (tokens) => {
          const data = JSON.stringify({ seq: tokens.seq, text: tokens.text });
          response.write(`event: token\ndata: ${data}\n\n`);
        });
        unwatch = await options.live.watches.watch(runId);
      }
    }
    if (started && !done.signal.aborted) response.write("event: end\ndata: {}\n\n");
  } catch (error) {
    if (!started) {
      const notFound = error instanceof RunNotFoundError;
      if (!notFound) options.logger.error({ err: error, runId }, "run event stream failed");
      response.head(notFound ? 404 : 500, { "content-type": "text/plain" });
      response.end(notFound ? "no run has this id\n" : "internal error\n");
      return;
    }
    // Mid-stream: the client reconnects and gets a fresh snapshot.
    options.logger.warn({ err: error, runId }, "run event stream ended by an error");
  } finally {
    unsubscribe?.();
    unwatch?.();
    clearInterval(ping);
    request.off("close", stop);
    options.stopping.removeEventListener("abort", stop);
  }
  response.end();
}
