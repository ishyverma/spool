import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["*/test/**/*.test.ts", "examples/*/test/**/*.test.ts"],
    globalSetup: ["./engine/test/support/global-setup.ts"],
    // The first run pulls the Postgres image.
    hookTimeout: 60_000,
    // Stress and property tests do real work against Postgres; a slow CI runner must not
    // turn that into a spurious failure. A hung test still fails.
    testTimeout: 60_000,
  },
});
