import { randomUUID } from "node:crypto";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, TEST_API_KEY, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";

let db: TestDatabase;
let server: RunningServer;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db);
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const input = fromJson(ValueSchema, {});

interface ServerSentEvent {
  readonly event: string;
  readonly data: unknown;
}

/** Opens a run's event stream and hands its events out one at a time, as they arrive. */
async function openEvents(url: string, runId: string, apiKey = TEST_API_KEY) {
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

async function trigger(queue: string): Promise<string> {
  const { runId } = await runClient(server.url).triggerRun({
    tenantId: "t",
    workflow: "w",
    queue,
    input,
  });
  return runId;
}

describe("a run's event stream", () => {
  it("sends the run, then each change as a worker runs it, then the end", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue);
    const events = await openEvents(server.url, runId);
    const worker = new StreamWorker(transport(server.url), {
      workerId: "w1",
      queue,
      workflows: ["w"],
      pull: 1,
    });
    try {
      expect(events.response.headers.get("content-type")).toBe("text/event-stream");
      expect(await events.next()).toMatchObject({
        event: "snapshot",
        data: { run: { runId, status: "queued" }, steps: [] },
      });

      const task = await worker.next("task");
      await worker.report({ ...task, seq: 0, name: "plan", output: 1 });
      // The claim and the step may arrive as one change or two; wait for the step.
      let snapshot: ServerSentEvent | undefined;
      do snapshot = await events.next();
      while (snapshot !== undefined && JSON.stringify(snapshot.data).includes('"steps":[]'));
      expect(snapshot).toMatchObject({
        event: "snapshot",
        data: { run: { status: "running" }, steps: [{ name: "plan", output: 1 }] },
      });

      await worker.complete({ ...task, output: "done" });
      let last: ServerSentEvent | undefined;
      for (let event = await events.next(); event !== undefined; event = await events.next()) {
        if (event.event === "end") break;
        last = event;
      }
      expect(last).toMatchObject({ data: { run: { status: "succeeded" }, output: "done" } });
      // The server closed the stream after the end.
      expect(await events.next()).toBeUndefined();
    } finally {
      events.close();
      await worker.disconnect();
    }
  });

  it("sends a finished run once, then the end", async () => {
    const runId = await trigger(`q-${randomUUID()}`);
    await runClient(server.url).cancelRun({ runId });
    const events = await openEvents(server.url, runId);

    expect(await events.next()).toMatchObject({ data: { run: { status: "cancelled" } } });
    expect(await events.next()).toMatchObject({ event: "end" });
    expect(await events.next()).toBeUndefined();
  });

  it.each([
    ["no API key", (id: string) => ({ id, key: "" }), 401],
    ["a malformed run id", () => ({ id: "not-a-uuid", key: TEST_API_KEY }), 400],
    ["an unknown run", () => ({ id: randomUUID(), key: TEST_API_KEY }), 404],
  ])("refuses %s", async (_case, request, status) => {
    const { id, key } = request(randomUUID());
    const response = await fetch(`${server.url}/v1/runs/${id}/events`, {
      headers: key === "" ? {} : { authorization: `Bearer ${key}` },
    });
    expect(response.status).toBe(status);
  });

  it("refuses streams past the engine's limit with 503", async () => {
    const limited = await startTestServer(db, { maxEventStreams: 1 });
    const runId = await trigger(`q-${randomUUID()}`);
    const first = await openEvents(limited.url, runId);
    try {
      await first.next();
      const second = await fetch(`${limited.url}/v1/runs/${runId}/events`, {
        headers: { authorization: `Bearer ${TEST_API_KEY}` },
      });
      expect(second.status).toBe(503);
    } finally {
      first.close();
      await limited.close();
    }
  });

  it("ends open streams when the engine shuts down, so shutdown does not wait on them", async () => {
    const stopping = new AbortController();
    const engine = await startTestServer(db, { stopping: stopping.signal, drainTimeoutMs: 10_000 });
    const runId = await trigger(`q-${randomUUID()}`);
    const events = await openEvents(engine.url, runId);
    await events.next();

    const started = performance.now();
    stopping.abort();
    await engine.close();

    expect(performance.now() - started).toBeLessThan(2000);
    expect(await events.next()).toBeUndefined();
  });
});
