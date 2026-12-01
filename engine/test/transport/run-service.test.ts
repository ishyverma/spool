import { randomUUID } from "node:crypto";
import http2 from "node:http2";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { RunService } from "@spool/proto/spool/v1/runs_pb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, startTestServer, TEST_API_KEY } from "../support/server.js";

let db: TestDatabase;
let server: RunningServer;
let client: Client<typeof RunService>;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db);
  // JSON encoding, as curl would send it.
  client = runClient(server.url, { binary: false });
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const json = (value: Parameters<typeof fromJson<typeof ValueSchema>>[1]) =>
  fromJson(ValueSchema, value);

async function connectError(call: Promise<unknown>): Promise<ConnectError> {
  const error: unknown = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (error instanceof ConnectError) return error;
  throw new Error(`expected a ConnectError, got ${String(error)}`);
}

describe("RunService.TriggerRun over HTTP/2", () => {
  it("creates a run and returns it again for the same idempotency key", async () => {
    const request = {
      tenantId: `t-${randomUUID()}`,
      workflow: "research-agent",
      input: json({ topic: "queues" }),
      idempotencyKey: "k-1",
    };

    const first = await client.triggerRun(request);
    const second = await client.triggerRun(request);

    expect(first.created).toBe(true);
    expect(second).toMatchObject({ runId: first.runId, created: false });
    const [task] = await db.sql`SELECT queue FROM tasks WHERE run_id = ${first.runId}`;
    expect(task).toEqual({ queue: "default" });
  });

  it("maps a key reused with different input to ALREADY_EXISTS", async () => {
    const request = { tenantId: `t-${randomUUID()}`, workflow: "w", idempotencyKey: "k" };
    await client.triggerRun({ ...request, input: json(1) });

    const error = await connectError(client.triggerRun({ ...request, input: json(2) }));

    expect(error.code).toBe(Code.AlreadyExists);
  });

  it.each([
    ["an empty tenant", { tenantId: "", workflow: "w", input: json(1) }],
    ["an empty workflow", { tenantId: "t", workflow: "", input: json(1) }],
    ["a missing input", { tenantId: "t", workflow: "w" }],
    [
      "an empty idempotency key",
      { tenantId: "t", workflow: "w", input: json(1), idempotencyKey: "" },
    ],
    ["a tenant over 128 characters", { tenantId: "t".repeat(129), workflow: "w", input: json(1) }],
  ])("rejects %s as INVALID_ARGUMENT", async (_case, request) => {
    const error = await connectError(client.triggerRun(request));

    expect(error.code).toBe(Code.InvalidArgument);
  });

  it("rejects input over 256 KiB without echoing it", async () => {
    const secret = "s3cret-".repeat(40_000);

    const error = await connectError(
      client.triggerRun({ tenantId: "t", workflow: "w", input: json({ secret }) }),
    );

    expect(error.code).toBe(Code.InvalidArgument);
    expect(error.rawMessage).not.toContain("s3cret");
  });

  it("hides database errors behind INTERNAL", async () => {
    const broken = await createTestDatabase();
    await broken.sql`DROP TABLE tasks`;
    const brokenServer = await startTestServer(broken);
    const brokenClient = runClient(brokenServer.url);

    try {
      const error = await connectError(
        brokenClient.triggerRun({ tenantId: "t", workflow: "w", input: json(1) }),
      );

      expect(error.code).toBe(Code.Internal);
      expect(error.rawMessage).toBe("internal error");
    } finally {
      await brokenServer.close();
      await broken.drop();
    }
  });

  it("always includes `created` in JSON responses, even when it is false", async () => {
    const body = JSON.stringify({
      tenantId: `t-${randomUUID()}`,
      workflow: "w",
      input: 1,
      idempotencyKey: "k",
    });
    const send = async () => {
      const session = http2.connect(server.url);
      try {
        return await new Promise<string>((resolve, reject) => {
          const stream = session.request({
            ":method": "POST",
            ":path": "/spool.v1.RunService/TriggerRun",
            "content-type": "application/json",
            authorization: `Bearer ${TEST_API_KEY}`,
          });
          let text = "";
          stream.setEncoding("utf8");
          stream.on("data", (chunk: string) => {
            text += chunk;
          });
          stream.on("end", () => {
            resolve(text);
          });
          stream.on("error", reject);
          stream.end(body);
        });
      } finally {
        session.close();
      }
    };

    await send();

    expect(JSON.parse(await send())).toMatchObject({ created: false });
  });

  it("cuts a connection whose client never reads its response once the drain timeout passes", async () => {
    const own = await startTestServer(db, { drainTimeoutMs: 200 });
    const session = http2.connect(own.url);
    const stream = session.request({
      ":method": "POST",
      ":path": "/spool.v1.RunService/TriggerRun",
      "content-type": "application/json",
      authorization: `Bearer ${TEST_API_KEY}`,
    });
    stream.on("error", () => undefined);
    session.on("error", () => undefined);
    stream.end(JSON.stringify({ tenantId: "t", workflow: "w", input: 1 }));
    await new Promise((resolve) => stream.once("response", resolve));

    const started = performance.now();
    await own.close();

    expect(performance.now() - started).toBeGreaterThanOrEqual(150);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(session.destroyed || session.closed).toBe(true);
  });

  it("closes while a client still holds an open connection", async () => {
    const extra = await startTestServer(db);
    const extraClient = runClient(extra.url);
    await extraClient.triggerRun({ tenantId: "t", workflow: "w", input: json(1) });

    await expect(extra.close()).resolves.toBeUndefined();
  });
});
