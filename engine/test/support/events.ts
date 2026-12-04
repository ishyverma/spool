import { TEST_API_KEY } from "./server.js";

export interface ServerSentEvent {
  readonly event: string;
  readonly data: unknown;
}

/** Opens a run's event stream and hands its events out one at a time, as they arrive. */
export async function openEvents(url: string, runId: string, apiKey = TEST_API_KEY) {
  const abort = new AbortController();
  const response = await fetch(`${url}/v1/runs/${runId}/events`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: abort.signal,
  });
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const next = async (): Promise<ServerSentEvent | undefined> => {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (block.startsWith(":")) continue; // A ping.
        const fields = new Map(
          block.split("\n").map((line) => {
            const colon = line.indexOf(": ");
            return [line.slice(0, colon), line.slice(colon + 2)] as const;
          }),
        );
        return { event: fields.get("event") ?? "", data: JSON.parse(fields.get("data") ?? "null") };
      }
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) return undefined;
      buffer += chunk.value;
    }
  };
  return {
    response,
    next,
    close: () => {
      abort.abort();
    },
  };
}
