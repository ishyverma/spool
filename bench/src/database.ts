import { randomUUID } from "node:crypto";
import postgres from "postgres";

export interface BenchDatabase {
  readonly url: string;
  readonly sql: postgres.Sql;
  drop(): Promise<void>;
}

/**
 * A fresh, empty database on the given server for one benchmark point, so points never
 * share table bloat or caches and nothing touches the development data on the same server.
 * The engine creates the schema when it starts.
 */
export async function createBenchDatabase(adminUrl: string): Promise<BenchDatabase> {
  const name = `bench_${randomUUID().replaceAll("-", "")}`;
  await asAdmin(adminUrl, `CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const sql = postgres(url.href, { max: 2, onnotice: () => undefined });
  return {
    url: url.href,
    sql,
    async drop() {
      await sql.end();
      await asAdmin(adminUrl, `DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

async function asAdmin(url: string, statement: string): Promise<void> {
  const admin = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    // Identifiers cannot be bound parameters; the name is generated above.
    await admin.unsafe(statement);
  } finally {
    await admin.end();
  }
}

/** The server's version and the settings that most affect write throughput. */
export async function serverSettings(sql: postgres.Sql): Promise<Record<string, string>> {
  const rows = await sql<{ name: string; setting: string }[]>`
    SELECT name, setting FROM pg_settings
    WHERE name IN ('server_version', 'shared_buffers', 'synchronous_commit', 'fsync',
                   'wal_level', 'max_connections', 'checkpoint_timeout', 'max_wal_size')
    ORDER BY name`;
  return Object.fromEntries(rows.map((row) => [row.name, row.setting]));
}
