import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["*/test/**/*.test.ts"],
    globalSetup: ["./engine/test/support/global-setup.ts"],
    // The first run pulls the Postgres image.
    hookTimeout: 60_000,
  },
});
