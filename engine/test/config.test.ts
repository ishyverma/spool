import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

function loadFailure(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected loadConfig to reject this environment");
}

describe("loadConfig", () => {
  it("returns typed config for a valid environment", () => {
    const config = loadConfig({ DATABASE_URL: "postgres://spool:pw@localhost:5432/spool" });

    expect(config).toEqual({ databaseUrl: "postgres://spool:pw@localhost:5432/spool" });
  });

  it("accepts the postgresql:// scheme", () => {
    const config = loadConfig({ DATABASE_URL: "postgresql://localhost/spool" });

    expect(config.databaseUrl).toBe("postgresql://localhost/spool");
  });

  it.each([
    ["is missing", undefined],
    ["is empty", ""],
    ["is not a URL", "localhost:5432"],
    ["uses another scheme", "mysql://localhost/spool"],
  ])("refuses to start when DATABASE_URL %s", (_case, value) => {
    const error = loadFailure({ DATABASE_URL: value });

    expect(error.code).toBe("INVALID_CONFIG");
    expect(error.message).toContain("DATABASE_URL");
  });

  it("never echoes the rejected value, which may hold a password", () => {
    const error = loadFailure({ DATABASE_URL: "mysql://spool:hunter2@localhost/spool" });

    expect(error.message).not.toContain("hunter2");
  });
});
