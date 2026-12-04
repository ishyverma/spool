import { randomUUID } from "node:crypto";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { openEvents, type ServerSentEvent } from "../support/events.js";
import { runClient, startTestServer, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;
/** Two engines on one database: the viewer is served by one, the worker by the other. */
let viewerEngine: RunningServer;
let workerEngine: RunningServer;

beforeAll(async () => {
  db = await createTestDatabase();
  viewerEngine = await startTestServer(db);
  workerEngine = await startTestServer(db);
});

afterAll(async () => {
  await viewerEngine.close();
  await workerEngine.close();
  await db.drop();
});

describe("live ctx.llm tokens", () => {
  it("reach a viewer on another engine, only from the worker holding the lease", async () => {
    const queue = `q-${randomUUID()}`;
    const { runId } = await runClient(workerEngine.url).triggerRun({
      tenantId: "t",
      workflow: "w",
      queue,
      input: fromJson(ValueSchema, {}),
    });
    const worker = new StreamWorker(transport(workerEngine.url), {
      workerId: "w1",
      queue,
      workflows: ["w"],
      pull: 1,
    });
    const task = await worker.next("task");
    const events = await openEvents(viewerEngine.url, runId);
    const tokens = (text: string, attempt = task.attempt) => {
      worker.send({
        kind: { case: "llmTokens", value: { taskId: task.taskId, attempt, seq: 0, text } },
      });
    };
    try {
      expect(await events.next()).toMatchObject({ event: "snapshot" });
      // The watch is recorded once the first snapshot is out; the worker's engine sees it
      // at its next refresh. Until then its tokens are dropped, as nobody is watching.
      await waitFor(async () => {
        const [row] = await db.sql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM run_watches WHERE run_id = ${runId}`;
        return (row?.count ?? 0) > 0;
      }, "the viewer's watch");

      let first: ServerSentEvent | undefined;
      const sending = setInterval(() => {
        tokens("Hel");
      }, 50);
      try {
        do first = await events.next();
        while (first?.event !== "token");
      } finally {
        clearInterval(sending);
      }
      expect(first).toEqual({ event: "token", data: { seq: 0, text: "Hel" } });

      // A stale attempt's text is dropped; the holder's next text arrives after the rest.
      tokens("forged", task.attempt + 1);
      tokens("lo!");
      let next: ServerSentEvent | undefined;
      do next = await events.next();
      while (
        next !== undefined &&
        (next.event !== "token" || JSON.stringify(next.data).includes('"Hel"'))
      );
      expect(next).toEqual({ event: "token", data: { seq: 0, text: "lo!" } });
    } finally {
      events.close();
      await worker.disconnect();
    }
    // The viewer left: its watch goes with it.
    await waitFor(async () => {
      const [row] = await db.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM run_watches WHERE run_id = ${runId}`;
      return row?.count === 0;
    }, "the watch to be removed");
  });
});
