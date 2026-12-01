import { defineConfig } from "drizzle-kit";
import { loadConfig } from "./src/config.js";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/store/schema.ts",
  out: "./drizzle",
  // Generating migrations works offline; only commands that connect need a real URL.
  dbCredentials: {
    url: process.env.DATABASE_URL === undefined ? "" : loadConfig(process.env).databaseUrl,
  },
});
