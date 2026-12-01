import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    adminDatabaseUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Test files run in parallel against this one server, each with its own pools.
  const container = await new PostgreSqlContainer("postgres:18")
    .withCommand(["postgres", "-c", "max_connections=500"])
    .start();
  project.provide("adminDatabaseUrl", container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
