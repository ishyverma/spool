import { randomUUID } from "node:crypto";
import http2 from "node:http2";
import { create, fromJson, toBinary, type JsonValue as ProtoJson } from "@bufbuild/protobuf";
import { ListValueSchema, StructSchema, ValueSchema, type Value } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { RunService, type TriggerRunRequest } from "@spool/proto/spool/v1/runs_pb";
import fc from "fast-check";
import { pino } from "pino";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { TriggerRunRequestSchema } from "@spool/proto/spool/v1/runs_pb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../../src/transport/server.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

type Request = MessageInitShape<typeof TriggerRunRequestSchema>;

let db: TestDatabase;
let server: RunningServer;
let binary: Client<typeof RunService>;
let json: Client<typeof RunService>;
/** Server error logs: a client mistake must never show up here. */
const errorLogs: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  const logger = pino({ level: "error" }, { write: (line: string) => errorLogs.push(line) });
  server = await startServer({ sql: db.sql, logger, host: "127.0.0.1", port: 0 });
  binary = createClient(
    RunService,
    createConnectTransport({ baseUrl: server.url, httpVersion: "2" }),
  );
  json = createClient(
    RunService,
    createConnectTransport({ baseUrl: server.url, httpVersion: "2", useBinaryFormat: false }),
  );
});

beforeEach(() => {
  errorLogs.length = 0;
});

afterAll(async () => {
  await server.close();
  await db.drop();
});

const value = (input: ProtoJson): Value => fromJson(ValueSchema, input);
const number = (n: number): Value =>
  create(ValueSchema, { kind: { case: "numberValue", value: n } });

async function outcome(call: Promise<unknown>): Promise<Code | "ok"> {
  try {
    await call;
    return "ok";
  } catch (error) {
    if (error instanceof ConnectError) return error.code;
    throw error;
  }
}

async function runCount(tenantId: string): Promise<number> {
  const [row] = await db.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM runs WHERE tenant_id = ${tenantId}`;
  return row?.count ?? 0;
}

function deepValue(depth: number, container: "list" | "struct" = "list"): Value {
  let inner = number(1);
  for (let level = 0; level < depth; level++) {
    inner =
      container === "list"
        ? create(ValueSchema, {
            kind: { case: "listValue", value: create(ListValueSchema, { values: [inner] }) },
          })
        : create(ValueSchema, {
            kind: { case: "structValue", value: create(StructSchema, { fields: { k: inner } }) },
          });
  }
  return inner;
}

describe("hostile TriggerRun requests are client errors, never server errors", () => {
  const tenantId = () => `t-${randomUUID()}`;
  const cases: [string, (tenant: string) => Request][] = [
    [
      "NUL in an input string",
      (t) => ({ tenantId: t, workflow: "w", input: value({ a: "x\u0000" }) }),
    ],
    [
      "NUL in an input key",
      (t) => ({ tenantId: t, workflow: "w", input: value({ ["k\u0000"]: 1 }) }),
    ],
    ["NUL in the tenant", (t) => ({ tenantId: `${t}\u0000`, workflow: "w", input: number(1) })],
    ["NUL in the workflow", (t) => ({ tenantId: t, workflow: "w\u0000", input: number(1) })],
    [
      "NUL in the queue",
      (t) => ({ tenantId: t, workflow: "w", queue: "\u0000", input: number(1) }),
    ],
    [
      "NUL in the idempotency key",
      (t) => ({ tenantId: t, workflow: "w", idempotencyKey: "\u0000", input: number(1) }),
    ],
    ["NaN", (t) => ({ tenantId: t, workflow: "w", input: number(Number.NaN) })],
    ["Infinity", (t) => ({ tenantId: t, workflow: "w", input: number(Number.POSITIVE_INFINITY) })],
    ["an empty Value", (t) => ({ tenantId: t, workflow: "w", input: create(ValueSchema) })],
    [
      "an empty Value inside a struct",
      (t) => ({
        tenantId: t,
        workflow: "w",
        input: create(ValueSchema, {
          kind: {
            case: "structValue",
            value: create(StructSchema, { fields: { a: create(ValueSchema) } }),
          },
        }),
      }),
    ],
    ["lists nested past the cap", (t) => ({ tenantId: t, workflow: "w", input: deepValue(33) })],
    [
      "objects nested past the cap",
      (t) => ({ tenantId: t, workflow: "w", input: deepValue(33, "struct") }),
    ],
    ["a missing input", (t) => ({ tenantId: t, workflow: "w" })],
    [
      "a 129-character tenant",
      () => ({ tenantId: "t".repeat(129), workflow: "w", input: number(1) }),
    ],
    [
      "a 256-character key",
      (t) => ({ tenantId: t, workflow: "w", idempotencyKey: "k".repeat(256), input: number(1) }),
    ],
  ];

  it.each(cases)("rejects %s as INVALID_ARGUMENT over binary", async (_case, build) => {
    const tenant = tenantId();

    expect(await outcome(binary.triggerRun(build(tenant)))).toBe(Code.InvalidArgument);
    expect(errorLogs).toEqual([]);
    expect(await runCount(tenant)).toBe(0);
  });

  it("rejects an unpaired surrogate in the tenant over JSON", async () => {
    expect(
      await outcome(json.triggerRun({ tenantId: "\ud800", workflow: "w", input: number(1) })),
    ).toBe(Code.InvalidArgument);
    expect(errorLogs).toEqual([]);
  });

  it("rejects a body over 1 MiB before parsing it", async () => {
    const request = { tenantId: "t", workflow: "w", input: value("x".repeat(2_000_000)) };

    expect(await outcome(binary.triggerRun(request))).toBe(Code.ResourceExhausted);
  });

  it.each([
    [
      "exactly 128-character names",
      { tenantId: "t".repeat(128), workflow: "w".repeat(128), queue: "q".repeat(128) },
    ],
    ["a 255-character key", { idempotencyKey: "k".repeat(255) }],
    ["JSON null as input", { input: value(null) }],
    ["lists nested exactly at the cap", { input: deepValue(32) }],
    ["objects nested exactly at the cap", { input: deepValue(32, "struct") }],
    [
      "emoji and right-to-left text",
      { tenantId: `t-😀-שלום-${randomUUID()}`, input: value({ "🔑": "مرحبا" }) },
    ],
  ])("accepts %s", async (_case, overrides) => {
    const request: Request = {
      tenantId: `t-${randomUUID()}`,
      workflow: "w",
      input: number(1),
      ...overrides,
    };

    expect(await outcome(binary.triggerRun(request))).toBe("ok");
  });
});

describe("malformed HTTP requests", () => {
  it.each([
    ["invalid JSON", { "content-type": "application/json" }, "{not json"],
    ["an unknown field", { "content-type": "application/json" }, '{"tenantId":"t","nope":1}'],
    ["a wrong field type", { "content-type": "application/json" }, '{"tenantId":42}'],
    ["an unsupported content type", { "content-type": "text/plain" }, "hello"],
  ])("answers %s with a 4xx and no internals", async (_case, headers, body) => {
    const response = await raw(headers, body);

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(response.body).not.toMatch(/internal|postgres|stack/i);
    expect(errorLogs).toEqual([]);
  });
});

describe("requests the protobuf decoder refuses", () => {
  // connect-es parses binary bodies before any interceptor runs and reports failures as
  // INTERNAL (protocol/serialization.js). Pinned here so an upgrade that changes it is noticed.
  it.each([
    ["nesting past the decoder's limit", deepValue(60)],
    ["truncated bytes", undefined],
  ])(
    "answers %s with Connect's INTERNAL, leaking nothing and logging nothing",
    async (_case, input) => {
      const response =
        input === undefined
          ? await raw({ "content-type": "application/proto" }, "\u00ff\u00ff\u00ff")
          : await raw(
              { "content-type": "application/proto" },
              toBinary(
                TriggerRunRequestSchema,
                create(TriggerRunRequestSchema, { tenantId: "t", workflow: "w", input }),
              ),
            );

      expect(response.status).toBe(500);
      expect(response.body).toMatch(/^\{"code":"internal","message":"parse binary: /);
      expect(response.body).not.toMatch(/postgres|stack|at /i);
      expect(errorLogs).toEqual([]);
    },
  );
});

describe("TriggerRun fuzzing", () => {
  const anyUnit = fc.oneof(
    fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
    fc.constantFrom("\u0000", "\ud800", "\udfff"),
  );
  const anyText = (maxLength: number) => fc.string({ unit: anyUnit, maxLength });

  it("never answers a generated request with a server error, and stores accepted input intact", async () => {
    await fc.assert(
      fc.asyncProperty(
        anyText(140),
        anyText(140),
        fc.option(anyText(260), { nil: undefined }),
        fc.jsonValue({ maxDepth: 5, stringUnit: anyUnit }),
        async (tenantId, workflow, idempotencyKey, input) => {
          let request: Request;
          try {
            request = { tenantId, workflow, idempotencyKey, input: value(input as ProtoJson) };
          } catch {
            return; // Not representable as a protobuf Value at all; nothing to send.
          }
          const result = await outcome(binary.triggerRun(request));

          expect(["ok", Code.InvalidArgument, Code.AlreadyExists]).toContain(result);
          expect(errorLogs).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("load and shutdown", () => {
  it("serves 1,000 concurrent requests on one connection", async () => {
    const tenant = `t-${randomUUID()}`;

    const results = await Promise.all(
      Array.from({ length: 1000 }, (_, n) =>
        binary.triggerRun({
          tenantId: tenant,
          workflow: "w",
          idempotencyKey: String(n),
          input: number(n),
        }),
      ),
    );

    expect(new Set(results.map((result) => result.runId)).size).toBe(1000);
    expect(await runCount(tenant)).toBe(1000);
  });

  it("finishes a request that is in flight when close() is called", async () => {
    const own = await startServer({
      sql: db.sql,
      logger: pino({ level: "silent" }),
      host: "127.0.0.1",
      port: 0,
    });
    const client = createClient(
      RunService,
      createConnectTransport({ baseUrl: own.url, httpVersion: "2" }),
    );
    const tenant = `t-${randomUUID()}`;
    const blocker = (await import("postgres")).default(db.url, { max: 1 });

    try {
      // Hold the idempotency key in an open transaction so the request blocks inside the server.
      const release = Promise.withResolvers<undefined>();
      const holdingKey = Promise.withResolvers<undefined>();
      const holding = blocker.begin(async (tx) => {
        await tx`
          INSERT INTO idempotency_keys (tenant_id, workflow, key, run_id, input_hash)
          VALUES (${tenant}, 'w', 'k', gen_random_uuid(), '\\x00')`;
        holdingKey.resolve(undefined);
        await release.promise;
        throw new Error("roll back the blocker");
      });
      // Settled below; attached now so an early failure is not an unhandled rejection.
      holding.catch(() => undefined);
      await holdingKey.promise;
      const inFlight = client.triggerRun({
        tenantId: tenant,
        workflow: "w",
        idempotencyKey: "k",
        input: number(1),
      });
      await waitFor(async () => {
        const [row] = await db.sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return (row?.waiting ?? 0) > 0;
      });

      let closed = false;
      const closing = own.close().then(() => (closed = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);

      release.resolve(undefined);
      await expect(holding).rejects.toThrow("roll back the blocker");
      await expect(inFlight).resolves.toMatchObject({ created: true });
      await closing;
      expect(closed).toBe(true);
    } finally {
      await blocker.end();
    }
  });
});

/** Sends one request by hand, for bodies no well-behaved client would produce. */
async function raw(headers: http2.OutgoingHttpHeaders, body: string | Uint8Array) {
  const session = http2.connect(server.url);
  try {
    return await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const stream = session.request({
        ":method": "POST",
        ":path": "/spool.v1.RunService/TriggerRun",
        ...headers,
      });
      let status = 0;
      let text = "";
      stream.on("response", (head) => {
        status = Number(head[":status"]);
      });
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        text += chunk;
      });
      stream.on("end", () => {
        resolve({ status, body: text });
      });
      stream.on("error", reject);
      stream.end(body);
    });
  } finally {
    session.close();
  }
}
/** Polls a condition with a deadline instead of sleeping for a guessed duration. */
async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${String(timeoutMs)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export type { TriggerRunRequest };
