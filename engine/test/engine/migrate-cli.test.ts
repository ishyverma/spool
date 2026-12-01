import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

const run = promisify(execFile);
const engineDir = fileURLToPath(new URL("../..", import.meta.url));

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`DROP SCHEMA public CASCADE`;
  await db.sql`CREATE SCHEMA public`;
  await db.sql`DROP SCHEMA drizzle CASCADE`;
});

afterAll(async () => {
  await db.drop();
});

describe("make migrate (drizzle-kit)", () => {
  it("migrates an empty database with only DATABASE_URL set", async () => {
    // The same command `make up` runs, with no engine settings in the environment.
    await run("pnpm", ["run", "db:migrate"], {
      cwd: engineDir,
      env: { PATH: process.env.PATH ?? "", DATABASE_URL: db.url },
    });

    const [row] = await db.sql`SELECT to_regclass('public.tasks')::text AS name`;
    expect(row).toEqual({ name: "tasks" });
  });
});
