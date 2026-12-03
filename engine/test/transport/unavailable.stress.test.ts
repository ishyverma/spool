import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/observability/metrics.js";
import { TaskNotifier } from "../../src/services/notifier.js";
import { Wakeups } from "../../src/services/wakeups.js";
import { AdmissionControl } from "../../src/services/admission.js";
import { startServer, type RunningServer } from "../../src/transport/server.js";
import { startBackendKiller, victimPool } from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";
import { runClient, TEST_API_KEY } from "../support/server.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const input = (n: number) => create(ValueSchema, { kind: { case: "numberValue", value: n } });

describe("database connection loss seen by API clients", () => {
  it("is reported as retryable UNAVAILABLE, and retrying with keys loses or duplicates no run", async () => {
    const pool = victimPool(db.url, 20);
    const levels: number[] = [];
    let server: RunningServer | undefined;
    const killer = startBackendKiller(db.url, 5);
    const tenantId = `t-${randomUUID()}`;
    const codes = new Map<Code, number>();

    try {
      const wakeups = new Wakeups();
      server = await startServer({
        sql: pool,
        logger: pino(
          { level: "warn" },
          {
            write: (line: string) => {
              const parsed: unknown = JSON.parse(line);
              levels.push(
                typeof parsed === "object" &&
                  parsed !== null &&
                  "level" in parsed &&
                  typeof parsed.level === "number"
                  ? parsed.level
                  : Number.NaN,
              );
            },
          },
        ),
        admission: new AdmissionControl({ maxQueueDepth: 1_000_000, retryAfterSeconds: 1 }),
        metrics: createMetrics(),
        leaseMs: 30_000,
        pollIntervalMs: 250,
        retry: { baseMs: 10, capMs: 100 },
        stopping: new AbortController().signal,
        apiKey: TEST_API_KEY,
        host: "127.0.0.1",
        port: 0,
        maxConnections: 10_000,
        maxWorkerStreams: 1000,
        llmPrices: new Map(),
        groupCommit: { maxBatch: 100, maxFlushes: 4 },
        wakeups,
        notifier: new TaskNotifier(wakeups, () => Promise.resolve(), pino({ level: "silent" })),
      });
      const client = runClient(server.url);
      await Promise.all(
        Array.from({ length: 200 }, async (_, n) => {
          for (let attempt = 1; ; attempt++) {
            try {
              return await client.triggerRun({
                tenantId,
                workflow: "w",
                idempotencyKey: String(n),
                input: input(n),
              });
            } catch (error) {
              if (!(error instanceof ConnectError)) throw error;
              codes.set(error.code, (codes.get(error.code) ?? 0) + 1);
              if (error.code !== Code.Unavailable || attempt >= 200) throw error;
            }
          }
        }),
      );
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
      await server?.close();
      await pool.end();
    }

    expect([...codes.keys()]).toEqual([Code.Unavailable]);
    // Logged as warnings: an outage is not a bug in Spool.
    expect(levels.every((level) => level === 40)).toBe(true);
    const [row] = await db.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM runs WHERE tenant_id = ${tenantId}`;
    expect(row?.count).toBe(200);
  });
});
