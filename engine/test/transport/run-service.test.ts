import { randomUUID } from "node:crypto";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { RunService } from "@spool/proto/spool/v1/runs_pb";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

const silent = pino({ level: "silent" });

let db: TestDatabase;
let server: RunningServer;
let client: Client<typeof RunService>;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startServer({ sql: db.sql, logger: silent, host: "127.0.0.1", port: 0 });
  client = createClient(
    RunService,
    // JSON encoding, as curl would send it.
    createConnectTransport({ baseUrl: server.url, httpVersion: "2", useBinaryFormat: false }),
  );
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
    const brokenServer = await startServer({
      sql: broken.sql,
      logger: silent,
      host: "127.0.0.1",
      port: 0,
    });
    const brokenClient = createClient(
      RunService,
      createConnectTransport({ baseUrl: brokenServer.url, httpVersion: "2" }),
    );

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

  it("closes while a client still holds an open connection", async () => {
    const extra = await startServer({ sql: db.sql, logger: silent, host: "127.0.0.1", port: 0 });
    const extraClient = createClient(
      RunService,
      createConnectTransport({ baseUrl: extra.url, httpVersion: "2" }),
    );
    await extraClient.triggerRun({ tenantId: "t", workflow: "w", input: json(1) });

    await expect(extra.close()).resolves.toBeUndefined();
  });
});
