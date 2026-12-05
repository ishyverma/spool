import { createServer, type AddressInfo } from "node:net";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../../engine/src/store/migrate.js";
import { runPostgresRestart } from "../src/scenarios/postgres-restart.js";

// A server of its own: restarting the suite's shared one would break every other test.
// Its host port is fixed, so it is the same address after each restart, as a real
// database's would be.
let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  const port = await freePort();
  container = await new PostgreSqlContainer("postgres:18")
    .withExposedPorts({ container: 5432, host: port })
    .start();
  await applyMigrations(container.getConnectionUri());
});

afterAll(async () => {
  await container.stop();
});

describe("Postgres restarted mid-load (CI length)", () => {
  it("has the engines reconnect on their own, losing no committed step and no run", async () => {
    const result = await runPostgresRestart({
      databaseUrl: container.getConnectionUri(),
      restart: () => container.restart(),
      engines: 2,
      workers: 3,
      concurrency: 4,
      runs: 20,
      steps: 6,
      sleepMs: 100,
      restarts: 3,
      restartEveryMs: 1_500,
      leaseSeconds: 2,
    });

    expect(result.report.violations).toEqual([]);
    expect(result.report.runs).toBe(60);
    // The restarts hit work in progress, and every step committed before one survived it.
    expect(result.committedBeforeRestarts).toBeGreaterThan(0);
    expect(result.lostSteps).toBe(0);
    expect(result.outageWarnings).toBeGreaterThan(0);
    expect(result.enginesDied).toBe(0);
    expect(result.engineErrors).toBe(0);
    expect(result.cleanExits).toBe(true);
  }, 180_000);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // listen() on a TCP port always yields an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
