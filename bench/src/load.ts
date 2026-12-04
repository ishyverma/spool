import { Agent, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

/**
 * POSTs `body` and resolves with the status code. Uses node:http, not fetch: Node 24's
 * fetch sets the socket's type of service on every write, which throws EINVAL on macOS for
 * a pooled socket the server is closing, and the throw escapes as an uncaught exception
 * that ends the whole harness (seen at about 5,000 triggers a second).
 */
export function post(
  url: URL,
  agent: Agent,
  headers: Record<string, string>,
  body: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      {
        method: "POST",
        agent,
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode ?? 0);
        });
        response.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

export interface LoadTarget {
  readonly url: string;
  readonly apiKey: string;
}

export interface LoadOptions {
  /** Engines to trigger runs on, in turn. */
  readonly targets: readonly LoadTarget[];
  readonly workflow: string;
  readonly input: unknown;
  /** The tenant of the n-th trigger; "bench" for all of them by default. */
  readonly tenant?: (n: number) => string;
  /** Runs triggered per second, on a fixed schedule. */
  readonly ratePerSec: number;
  readonly durationMs: number;
  /** Triggers in flight at once; a trigger due beyond this is counted as dropped. */
  readonly maxInFlight: number;
}

export interface LoadResult {
  /** Triggers the schedule called for. */
  readonly due: number;
  readonly accepted: number;
  /** Answered 429: the engine shed load (backpressure, invariant 9). */
  readonly shed: number;
  readonly failed: number;
  /** Due while maxInFlight requests were outstanding: the generator could not keep up. */
  readonly dropped: number;
}

/**
 * An open-loop load generator: triggers follow a fixed schedule whatever the engine's
 * replies, so a slow engine shows up as latency and backlog instead of quietly lowering
 * the offered load (coordinated omission). Triggers use plain HTTP/1.1 JSON, as an
 * application would.
 */
export async function generateLoad(options: LoadOptions): Promise<LoadResult> {
  if (options.targets.length === 0) throw new RangeError("at least one target is needed");
  const endpoints = options.targets.map((target) => ({
    url: new URL(`${target.url}/spool.v1.RunService/TriggerRun`),
    headers: { "content-type": "application/json", authorization: `Bearer ${target.apiKey}` },
  }));
  // Keep-alive connections, as an application's HTTP client would keep them.
  const agent = new Agent({ keepAlive: true, maxSockets: options.maxInFlight });
  const bodyFor = triggerBodies(options.workflow, options.input, options.tenant);
  const counts = { accepted: 0, shed: 0, failed: 0, dropped: 0 };
  const pending = new Set<Promise<void>>();
  const total = Math.round((options.ratePerSec * options.durationMs) / 1000);
  const started = performance.now();
  let sent = 0;

  const fire = (n: number) => {
    // Round-robin over the engines, as a load balancer in front of them would.
    const target = endpoints[n % endpoints.length];
    if (target === undefined) return;
    const call = (async () => {
      try {
        const status = await post(target.url, agent, target.headers, bodyFor(n));
        if (status >= 200 && status < 300) counts.accepted++;
        else if (status === 429) counts.shed++;
        else counts.failed++;
      } catch {
        counts.failed++;
      }
    })();
    pending.add(call);
    void call.finally(() => pending.delete(call));
  };

  while (sent < total) {
    const elapsed = performance.now() - started;
    const dueNow = Math.min(total, Math.floor((elapsed * options.ratePerSec) / 1000) + 1);
    for (; sent < dueNow; sent++) {
      if (pending.size >= options.maxInFlight) counts.dropped++;
      else fire(sent);
    }
    // The next trigger's due time, so the schedule holds without busy-waiting.
    const nextAt = (sent * 1000) / options.ratePerSec;
    await delay(Math.max(0, nextAt - (performance.now() - started)));
  }
  await Promise.all(pending);
  agent.destroy();
  return { due: total, ...counts };
}

/** Trigger bodies by trigger number; serialised once when every trigger is the same. */
function triggerBodies(
  workflow: string,
  input: unknown,
  tenant: ((n: number) => string) | undefined,
): (n: number) => string {
  if (tenant === undefined) {
    const body = JSON.stringify({ tenantId: "bench", workflow, input });
    return () => body;
  }
  return (n) => JSON.stringify({ tenantId: tenant(n), workflow, input });
}

export interface BacklogOptions {
  readonly target: LoadTarget;
  readonly workflow: string;
  readonly input: unknown;
  readonly tenantId: string;
  readonly runs: number;
  /** Triggers in flight at once. */
  readonly concurrency: number;
  /** Gives up when the backlog is not queued in this long. */
  readonly timeoutMs: number;
}

export interface BacklogResult {
  readonly accepted: number;
  /** 429 answers along the way; each was retried after a pause. */
  readonly shed: number;
  readonly ms: number;
}

/**
 * Queues `runs` runs for one tenant as fast as the engine takes them: closed-loop, unlike
 * generateLoad, because this builds a backlog rather than measuring a rate. A trigger the
 * engine sheds (429) is sent again after a short pause; any other failure stops it.
 */
export async function enqueueBacklog(options: BacklogOptions): Promise<BacklogResult> {
  const url = new URL(`${options.target.url}/spool.v1.RunService/TriggerRun`);
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${options.target.apiKey}`,
  };
  const body = JSON.stringify({
    tenantId: options.tenantId,
    workflow: options.workflow,
    input: options.input,
  });
  const agent = new Agent({ keepAlive: true, maxSockets: options.concurrency });
  const started = performance.now();
  let next = 0;
  let accepted = 0;
  let shed = 0;
  const sender = async () => {
    while (next < options.runs) {
      if (performance.now() - started > options.timeoutMs) {
        throw new Error(
          `queued ${String(accepted)} of ${String(options.runs)} runs in ${String(options.timeoutMs)} ms`,
        );
      }
      next++;
      const status = await post(url, agent, headers, body);
      if (status >= 200 && status < 300) {
        accepted++;
      } else if (status === 429) {
        shed++;
        next--;
        await delay(100);
      } else {
        throw new Error(`a backlog trigger failed with HTTP ${String(status)}`);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: options.concurrency }, sender));
  } finally {
    agent.destroy();
  }
  return { accepted, shed, ms: performance.now() - started };
}
