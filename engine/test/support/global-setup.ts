import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    adminDatabaseUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Process tests and the kill -9 demo run compiled code (the engine, the SDK, the demo
  // workers); build every package so they never test stale output. Not the dashboard: no
  // test runs its build, which CI makes on its own.
  execFileSync("pnpm", ["-r", "--filter", "!@spool/dashboard", "run", "build"], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    stdio: "inherit",
  });
  // Test files run in parallel against this one server, each with its own pools.
  const container = await new PostgreSqlContainer("postgres:18")
    .withCommand(["postgres", "-c", "max_connections=500"])
    .start();
  project.provide("adminDatabaseUrl", container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
