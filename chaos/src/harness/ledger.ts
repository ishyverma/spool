import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One request to the ledger: an attempt at an effect. */
export interface LedgerCall {
  readonly key: string;
  /** False when the key had been seen before and the call changed nothing. */
  readonly applied: boolean;
  readonly value: unknown;
}

export interface Ledger {
  readonly url: string;
  /** Every call in arrival order, duplicates included. */
  readonly calls: readonly LedgerCall[];
  /** The effects that happened: one per key, with the value of the first call. */
  effects(): ReadonlyMap<string, unknown>;
  close(): Promise<void>;
}

/**
 * The ledger service (PRD "Chaos and correctness suite"): an external system that applies
 * each `Idempotency-Key` once, as payment and email providers do, and keeps every call. It
 * runs in the harness's own process, so it outlives the workers that call it, and it is
 * independent of Spool's database: the checker compares the two.
 */
export async function startLedger(
  onCall: (call: LedgerCall) => void = () => undefined,
): Promise<Ledger> {
  const calls: LedgerCall[] = [];
  const effects = new Map<string, unknown>();
  const server = createServer((request, response) => {
    const key = request.headers["idempotency-key"];
    if (request.method !== "POST" || typeof key !== "string" || key === "") {
      response.writeHead(400).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      let value: unknown;
      try {
        value = body === "" ? null : JSON.parse(body);
      } catch {
        response.writeHead(400).end();
        return;
      }
      const applied = !effects.has(key);
      if (applied) effects.set(key, value);
      const call = { key, applied, value };
      calls.push(call);
      onCall(call);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(call));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // listen() on a TCP port always yields an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    effects: () => effects,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

/** What a step sends: its effect, named by the step's idempotency key. */
export async function recordEffect(
  url: string,
  idempotencyKey: string,
  value: unknown,
): Promise<void> {
  const response = await fetch(`${url}/effects`, {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey, "content-type": "application/json" },
    body: JSON.stringify(value),
  });
  if (!response.ok) throw new Error(`the ledger answered ${String(response.status)}`);
}
