import type { Logger } from "pino";
import { z } from "zod";

/** Text a ctx.llm step produced, on its way to the run's live viewers (D114). */
export interface LiveTokens {
  readonly runId: string;
  readonly seq: number;
  readonly text: string;
}

type Viewer = (tokens: LiveTokens) => void;

/**
 * This engine's live viewers by run: event streams subscribe to a run, and tokens arriving
 * by NOTIFY, from this engine or another, are handed to each of them.
 */
export class TokenHub {
  readonly #viewers = new Map<string, Set<Viewer>>();

  subscribe(runId: string, viewer: Viewer): () => void {
    const viewers = this.#viewers.get(runId) ?? new Set();
    this.#viewers.set(runId, viewers);
    viewers.add(viewer);
    return () => {
      viewers.delete(viewer);
      if (viewers.size === 0) this.#viewers.delete(runId);
    };
  }

  deliver(tokens: LiveTokens): void {
    for (const viewer of this.#viewers.get(tokens.runId) ?? []) viewer(tokens);
  }
}

/** NOTIFY payloads are limited to 8,000 bytes; text is split well below that. */
export const MAX_TOKEN_CHUNK_BYTES = 6000;

/** Splits text into pieces of at most `maxBytes` UTF-8 bytes, never inside a character. */
export function chunkText(text: string, maxBytes = MAX_TOKEN_CHUNK_BYTES): string[] {
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes && current !== "") {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

/**
 * Passes a worker's tokens on to every engine by NOTIFY, but only for runs someone follows
 * (the watched set, refreshed from run_watches each second): tokens of a run nobody is
 * watching cost nothing past this check. Best effort: a failed NOTIFY drops the tokens,
 * which are never stored; the step's recorded output is what counts.
 */
export class TokenRelay {
  #watched: ReadonlySet<string> = new Set();

  constructor(
    private readonly publish: (payload: string) => Promise<void>,
    private readonly logger: Logger,
  ) {}

  /** The runs followed anywhere now. */
  setWatched(runIds: Iterable<string>): void {
    this.#watched = new Set(runIds);
  }

  /** Forwards the tokens if the run is watched; returns whether it was. */
  forward(tokens: LiveTokens): boolean {
    if (!this.#watched.has(tokens.runId)) return false;
    for (const text of chunkText(tokens.text)) {
      const payload = JSON.stringify({ r: tokens.runId, s: tokens.seq, t: text });
      void this.publish(payload).catch((error: unknown) => {
        this.logger.debug({ err: error, runId: tokens.runId }, "live tokens dropped");
      });
    }
    return true;
  }
}

const payloadSchema = z.object({ r: z.string(), s: z.number().int(), t: z.string() });

/** Reads a NOTIFY payload back; undefined for anything malformed, which is dropped. */
export function parseTokenPayload(payload: string): LiveTokens | undefined {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return undefined;
  }
  const parsed = payloadSchema.safeParse(value);
  return parsed.success
    ? { runId: parsed.data.r, seq: parsed.data.s, text: parsed.data.t }
    : undefined;
}
