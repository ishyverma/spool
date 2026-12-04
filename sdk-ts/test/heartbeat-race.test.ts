import http2 from "node:http2";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import type { ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  WorkerService,
  type ConnectRequest,
  type ConnectResponseSchema,
} from "@spool/proto/spool/v1/workers_pb";
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../engine/test/support/wait.js";
import { Channel } from "../src/channel.js";
import { Worker } from "../src/worker.js";
import { workflow } from "../src/workflow.js";
import { memoryLogger } from "./support/engine.js";

type Reply = MessageInitShape<typeof ConnectResponseSchema>;

const TASK_ID = 1n;
const ATTEMPT = 1;
let server: http2.Http2Server | undefined;

afterEach(async () => {
  const closing = server;
  server = undefined;
  if (closing === undefined) return;
  await new Promise<void>((resolve) => {
    closing.close(() => {
      resolve();
    });
  });
});

/**
 * A scripted engine for one run: it acknowledges the step at once, holds the completion's
 * acknowledgement, answers the next heartbeat that lists the run's lease with "lost", as
 * the real engine does once the completion has committed and deleted the task, and only
 * then acknowledges the completion: the order that, under load, the real engine's replies
 * can arrive in.
 */
async function startScriptedEngine(): Promise<string> {
  const routes = (router: ConnectRouter) => {
    router.service(WorkerService, {
      async *connect(requests: AsyncIterable<ConnectRequest>) {
        const replies = new Channel<Reply>();
        let heldCompletion: bigint | undefined;
        void (async () => {
          for await (const request of requests) {
            const { kind } = request;
            if (kind.case === "hello") {
              replies.push({
                kind: { case: "ready", value: { leaseMs: 30_000, heartbeatIntervalMs: 20 } },
              });
              replies.push({
                kind: {
                  case: "task",
                  value: {
                    taskId: TASK_ID,
                    runId: "01a2a000-0000-7000-8000-000000000001",
                    tenantId: "t",
                    workflow: "w",
                    attempt: ATTEMPT,
                    input: fromJson(ValueSchema, null),
                    journal: [],
                  },
                },
              });
            } else if (kind.case === "step") {
              replies.push({
                kind: { case: "ack", value: { requestId: kind.value.requestId, recorded: true } },
              });
            } else if (kind.case === "completion") {
              heldCompletion = kind.value.requestId;
            } else if (kind.case === "heartbeat") {
              const listsRun = kind.value.leases.some((l) => l.taskId === TASK_ID);
              const lost =
                heldCompletion !== undefined && listsRun
                  ? [{ taskId: TASK_ID, attempt: ATTEMPT }]
                  : [];
              replies.push({
                kind: { case: "heartbeatAck", value: { requestId: kind.value.requestId, lost } },
              });
              if (lost.length > 0 && heldCompletion !== undefined) {
                replies.push({
                  kind: { case: "ack", value: { requestId: heldCompletion, recorded: true } },
                });
                heldCompletion = undefined;
              }
            }
          }
          replies.close();
        })();
        yield* replies;
      },
    });
  };
  server = http2.createServer(connectNodeAdapter({ routes }));
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${String(address.port)}`;
}

describe("a heartbeat that reports a lease lost while the run's completion is in flight", () => {
  it("leaves the run to the completion's reply, which says it succeeded", async () => {
    const url = await startScriptedEngine();
    const logger = memoryLogger();
    const worker = new Worker({
      url,
      apiKey: "k",
      workflows: [workflow("w", (ctx) => ctx.step("only", () => 1))],
      logger,
    });
    worker.start();
    try {
      await waitFor(
        () => logger.entries.some((e) => e.message === "run completed" || e.level !== "info"),
        "the run to end",
      );
    } finally {
      await worker.stop();
    }

    expect(logger.entries.filter((e) => e.level === "warn" || e.level === "error")).toEqual([]);
    expect(logger.entries.map((e) => e.message)).toContain("run completed");
  });
});
