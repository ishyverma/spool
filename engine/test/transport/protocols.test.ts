import { randomUUID } from "node:crypto";
import net from "node:net";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { createClient } from "@connectrpc/connect";
import {
  createConnectTransport,
  createGrpcTransport,
  createGrpcWebTransport,
} from "@connectrpc/connect-node";
import { RunService } from "@spool/proto/spool/v1/runs_pb";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { startTestServer, TEST_API_KEY, withApiKey } from "../support/server.js";
import { waitFor } from "../support/wait.js";

let db: TestDatabase;
let server: RunningServer;

beforeAll(async () => {
  db = await createTestDatabase();
  server = await startTestServer(db, { protocolDetectTimeoutMs: 300 });
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const input = create(ValueSchema, { kind: { case: "numberValue", value: 1 } });
const auth = [withApiKey(TEST_API_KEY)];
const url = () => `${server.url}/spool.v1.RunService/TriggerRun`;
const body = () =>
  JSON.stringify({ tenantId: `t-${randomUUID()}`, workflow: "w", input: { a: 1 } });
const headers = {
  "content-type": "application/json",
  authorization: `Bearer ${TEST_API_KEY}`,
};

describe("one port serves every protocol (PRD F1)", () => {
  it.each([
    [
      "Connect over HTTP/1.1",
      () => createConnectTransport({ baseUrl: server.url, httpVersion: "1.1", interceptors: auth }),
    ],
    [
      "Connect over HTTP/2",
      () => createConnectTransport({ baseUrl: server.url, httpVersion: "2", interceptors: auth }),
    ],
    ["gRPC over HTTP/2", () => createGrpcTransport({ baseUrl: server.url, interceptors: auth })],
    [
      "gRPC-Web over HTTP/1.1",
      () => createGrpcWebTransport({ baseUrl: server.url, httpVersion: "1.1", interceptors: auth }),
    ],
  ])("%s", async (_name, transport) => {
    const client = createClient(RunService, transport());

    const result = await client.triggerRun({ tenantId: `t-${randomUUID()}`, workflow: "w", input });

    expect(result.created).toBe(true);
  });

  it("plain fetch(), as a webhook sender would, over HTTP/1.1", async () => {
    const response = await fetch(url(), { method: "POST", headers, body: body() });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ created: true });
  });

  it("many requests over one HTTP/1.1 keep-alive connection", async () => {
    for (let n = 0; n < 20; n++) {
      const response = await fetch(url(), { method: "POST", headers, body: body() });
      expect(response.status).toBe(200);
    }
  });

  it("answers HTTP/1.1 errors with the right status codes", async () => {
    const unauthenticated = await fetch(url(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body(),
    });
    const invalid = await fetch(url(), {
      method: "POST",
      headers,
      body: JSON.stringify({ tenantId: "", workflow: "w", input: 1 }),
    });

    expect(unauthenticated.status).toBe(401);
    expect(invalid.status).toBe(400);
  });

  it("drops a connection that never says which protocol it speaks", async () => {
    const socket = net.connect(
      new URL(server.url).port === "" ? 80 : Number(new URL(server.url).port),
      "127.0.0.1",
    );
    const started = performance.now();

    await new Promise<void>((resolve) =>
      socket.once("close", () => {
        resolve();
      }),
    );

    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("finishes an HTTP/1.1 request in flight during close, then closes its connection", async () => {
    const own = await startTestServer(db);
    const tenant = `t-${randomUUID()}`;
    const blocker = postgres(db.url, { max: 1 });
    const release = Promise.withResolvers<undefined>();
    const holdingKey = Promise.withResolvers<undefined>();
    try {
      const holding = blocker.begin(async (tx) => {
        await tx`
          INSERT INTO idempotency_keys (tenant_id, workflow, key, run_id, input_hash)
          VALUES (${tenant}, 'w', 'k', gen_random_uuid(), '\\x00')`;
        holdingKey.resolve(undefined);
        await release.promise;
        throw new Error("roll back the blocker");
      });
      holding.catch(() => undefined);
      await holdingKey.promise;
      const inFlight = fetch(`${own.url}/spool.v1.RunService/TriggerRun`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tenantId: tenant, workflow: "w", input: 1, idempotencyKey: "k" }),
      });
      await waitFor(async () => {
        const [row] = await db.sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return (row?.waiting ?? 0) > 0;
      }, "the request to block on the held key");

      const closing = own.close();
      release.resolve(undefined);
      const response = await inFlight;

      expect(response.status).toBe(200);
      expect(response.headers.get("connection")).toBe("close");
      expect(await response.json()).toMatchObject({ created: true });
      await closing;
    } finally {
      await blocker.end();
    }
  });

  it("closes promptly while an idle HTTP/1.1 keep-alive connection is open", async () => {
    const own = await startTestServer(db);
    const agentResponse = await fetch(`${own.url}/spool.v1.RunService/TriggerRun`, {
      method: "POST",
      headers,
      body: body(),
    });
    await agentResponse.text();
    const started = performance.now();

    await own.close();

    expect(performance.now() - started).toBeLessThan(2000);
  });
});
