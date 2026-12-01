import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { inject } from "vitest";
import { applyMigrations } from "../../src/store/migrate.js";

export interface TestDatabase {
  readonly sql: postgres.Sql;
  readonly url: string;
  drop(): Promise<void>;
}

/** A freshly migrated database of its own, so test files can run in parallel. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = inject("adminDatabaseUrl");
  const name = `test_${randomUUID().replaceAll("-", "")}`;
  await runAsAdmin(adminUrl, `CREATE DATABASE ${name}`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  await applyMigrations(url.href);
  const sql = postgres(url.href, { onnotice: () => undefined });

  return {
    sql,
    url: url.href,
    async drop() {
      await sql.end();
      await runAsAdmin(adminUrl, `DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

async function runAsAdmin(url: string, statement: string): Promise<void> {
  const admin = postgres(url, { max: 1 });
  try {
    // Identifiers cannot be bound parameters; the name above is generated here.
    await admin.unsafe(statement);
  } finally {
    await admin.end();
  }
}
