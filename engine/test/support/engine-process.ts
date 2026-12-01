import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { waitFor } from "./wait.js";

const entry = fileURLToPath(new URL("../../dist/main.js", import.meta.url));

export interface EngineProcess {
  readonly child: ChildProcess;
  /** Parsed JSON log lines from stdout. */
  readonly logs: Record<string, unknown>[];
  readonly stderr: () => string;
  readonly exited: Promise<number | null>;
  /** Resolves with the engine's URL once it logs that it is listening. */
  listening(): Promise<string>;
}

/** Runs the built engine (`dist/main.js`, compiled by the test global setup). */
export function spawnEngine(env: Record<string, string>): EngineProcess {
  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: Record<string, unknown>[] = [];
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    const lines = stdout.split("\n");
    stdout = lines.pop() ?? "";
    for (const line of lines)
      if (line.trim() !== "") logs.push(JSON.parse(line) as Record<string, unknown>);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => {
      resolve(code);
    });
  });

  return {
    child,
    logs,
    stderr: () => stderr,
    exited,
    async listening() {
      let url: string | undefined;
      await waitFor(() => {
        const line = logs.find((log) => log.msg === "listening");
        url = typeof line?.url === "string" ? line.url : undefined;
        return url !== undefined || child.exitCode !== null;
      }, "the engine to listen");
      if (url === undefined) throw new Error(`engine exited early: ${stderr}`);
      return url;
    },
  };
}
