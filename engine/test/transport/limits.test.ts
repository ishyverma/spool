import { randomUUID } from "node:crypto";
import net from "node:net";
import { Code } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { ERROR_CODE_HEADER } from "../../src/transport/errors.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, transport } from "../support/server.js";
import { StreamWorker } from "../support/stream-worker.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

function stream(server: RunningServer, workerId: string): StreamWorker {
  return new StreamWorker(transport(server.url), {
    workerId,
    queue: `q-${randomUUID()}`,
    pull: 0,
  });
}

describe("worker stream limit", () => {
  it("refuses streams past SPOOL_MAX_WORKER_STREAMS as retryable, and admits again once one closes", async () => {
    const server = await startTestServer(db, { maxWorkerStreams: 2 });
    const open = [stream(server, "a"), stream(server, "b")];
    try {
      await Promise.all(open.map((s) => s.next("ready")));

      const refused = stream(server, "c");
      const outcome = await refused.ended;
      expect(outcome.error?.code).toBe(Code.ResourceExhausted);
      expect(outcome.error?.metadata.get(ERROR_CODE_HEADER)).toBe("TOO_MANY_STREAMS");

      await open[0]?.disconnect();
      // The slot frees once the engine notices the disconnect.
      let admitted: StreamWorker | undefined;
      await waitFor(async () => {
        const attempt = stream(server, "d");
        const first = await Promise.race([
          attempt.next("ready").then(() => "ready" as const),
          attempt.ended.then(() => "refused" as const),
        ]);
        if (first === "ready") admitted = attempt;
        else await attempt.disconnect();
        return first === "ready";
      }, "a stream to be admitted after one closed");
      open.push(...(admitted === undefined ? [] : [admitted]));
    } finally {
      await Promise.all(open.map((s) => s.disconnect()));
      await server.close();
    }
  });
});

describe("connection limit", () => {
  it("closes connections past SPOOL_MAX_CONNECTIONS at once, and serves again once one closes", async () => {
    // Silent connections are otherwise dropped after this, which must not be what closes them.
    const server = await startTestServer(db, {
      maxConnections: 2,
      protocolDetectTimeoutMs: 60_000,
    });
    const { port } = new URL(server.url);
    const sockets: net.Socket[] = [];
    const connect = () =>
      new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(Number(port), "127.0.0.1", () => {
          resolve(socket);
        });
        socket.once("error", reject);
        sockets.push(socket);
      });
    const closed = (socket: net.Socket) =>
      new Promise<void>((resolve) => {
        if (socket.closed) resolve();
        else
          socket.once("close", () => {
            resolve();
          });
      });

    try {
      // Silent, unauthenticated connections: exactly what the cap protects against.
      const first = await connect();
      const second = await connect();
      const third = await connect();
      const verdict = await Promise.race([
        closed(third).then(() => "closed" as const),
        new Promise<"open">((resolve) =>
          setTimeout(() => {
            resolve("open");
          }, 2000),
        ),
      ]);
      expect(verdict).toBe("closed");
      expect([first.closed, second.closed]).toEqual([false, false]);

      second.destroy();
      await closed(second);
      const input = create(ValueSchema, { kind: { case: "numberValue", value: 1 } });
      await waitFor(
        async () =>
          runClient(server.url)
            .triggerRun({ tenantId: "t", workflow: "w", input })
            .then(
              () => true,
              () => false,
            ),
        "a request to be served after a connection closed",
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      await server.close();
    }
  });
});
