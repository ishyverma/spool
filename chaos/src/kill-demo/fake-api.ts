import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ApiCall {
  readonly key: string;
  /** False when the key had been seen before and the call changed nothing. */
  readonly applied: boolean;
}

export interface FakeApi {
  readonly url: string;
  readonly calls: readonly ApiCall[];
  close(): Promise<void>;
}

/**
 * A paid API that deduplicates by `Idempotency-Key`, as payment and email providers do:
 * the first request with a key has its effect, later ones are answered without one. It
 * runs in the demo's own process, so it outlives the workers that call it.
 */
export async function startFakeApi(onCall: (call: ApiCall) => void): Promise<FakeApi> {
  const calls: ApiCall[] = [];
  const seen = new Set<string>();
  const server = createServer((request, response) => {
    const key = request.headers["idempotency-key"];
    if (request.method !== "POST" || typeof key !== "string" || key === "") {
      response.writeHead(400).end();
      return;
    }
    const applied = !seen.has(key);
    seen.add(key);
    const call = { key, applied };
    calls.push(call);
    onCall(call);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(call));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // listen() on a TCP port always yields an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

/** What a step sends: the effect, named by the step's idempotency key. */
export async function callApi(url: string, idempotencyKey: string): Promise<void> {
  const response = await fetch(`${url}/summaries`, {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
  });
  if (!response.ok) throw new Error(`the summarization API answered ${String(response.status)}`);
}
