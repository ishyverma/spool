import { killChildrenOnSignals } from "../harness/processes.js";
import { runKillDemo } from "./demo.js";

// Ctrl+C stops the demo's engine and workers too.
killChildrenOnSignals();

/** `make demo`: runs the kill -9 demo against DATABASE_URL and exits 1 if a check fails. */
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || databaseUrl === "") {
  console.error("DATABASE_URL is required (make demo sets it for `make up`'s database)");
  process.exit(2);
}

console.log(
  "Spool kill -9 demo: a three-step run loses its worker mid-step and resumes on another.\n",
);
const result = await runKillDemo({
  databaseUrl,
  narrate: (line) => {
    console.log(line);
  },
});

console.log("\nChecks:");
for (const check of result.checks) {
  console.log(`  ${check.passed ? "✓" : "✗"} ${check.name} (${check.detail})`);
}
const failed = result.checks.filter((c) => !c.passed).length;
console.log(failed === 0 ? "\nAll checks passed." : `\n${String(failed)} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
