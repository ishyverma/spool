import { setTimeout as delay } from "node:timers/promises";

export interface LoadOptions {
  readonly url: string;
  readonly apiKey: string;
  readonly workflow: string;
  readonly input: unknown;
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
  const endpoint = `${options.url}/spool.v1.RunService/TriggerRun`;
  const body = JSON.stringify({
    tenantId: "bench",
    workflow: options.workflow,
    input: options.input,
  });
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${options.apiKey}`,
  };
  const counts = { accepted: 0, shed: 0, failed: 0, dropped: 0 };
  const pending = new Set<Promise<void>>();
  const total = Math.round((options.ratePerSec * options.durationMs) / 1000);
  const started = performance.now();
  let sent = 0;

  const fire = () => {
    const request = (async () => {
      try {
        const response = await fetch(endpoint, { method: "POST", headers, body });
        await response.arrayBuffer();
        if (response.ok) counts.accepted++;
        else if (response.status === 429) counts.shed++;
        else counts.failed++;
      } catch {
        counts.failed++;
      }
    })();
    pending.add(request);
    void request.finally(() => pending.delete(request));
  };

  while (sent < total) {
    const elapsed = performance.now() - started;
    const dueNow = Math.min(total, Math.floor((elapsed * options.ratePerSec) / 1000) + 1);
    for (; sent < dueNow; sent++) {
      if (pending.size >= options.maxInFlight) counts.dropped++;
      else fire();
    }
    // The next trigger's due time, so the schedule holds without busy-waiting.
    const nextAt = (sent * 1000) / options.ratePerSec;
    await delay(Math.max(0, nextAt - (performance.now() - started)));
  }
  await Promise.all(pending);
  return { due: total, ...counts };
}
