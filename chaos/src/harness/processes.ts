import { spawn, type ChildProcess } from "node:child_process";

/** A child process that prints one JSON object per line. */
export class JsonProcess {
  readonly lines: unknown[] = [];
  readonly exited: Promise<number | null>;
  readonly #child: ChildProcess;
  #stderr = "";
  #onLine: ((line: unknown) => void) | undefined;

  constructor(entry: string, env: Record<string, string>, onLine?: (line: unknown) => void) {
    this.#onLine = onLine;
    this.#child = spawn(process.execPath, [entry], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let partial = "";
    this.#child.stdout?.setEncoding("utf8");
    this.#child.stdout?.on("data", (chunk: string) => {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim() === "") continue;
        const line: unknown = JSON.parse(part);
        this.lines.push(line);
        this.#onLine?.(line);
      }
    });
    this.#child.stderr?.setEncoding("utf8");
    this.#child.stderr?.on("data", (chunk: string) => {
      this.#stderr += chunk;
    });
    this.exited = new Promise((resolve) => {
      this.#child.on("exit", (code) => {
        resolve(code);
      });
    });
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get isRunning(): boolean {
    return this.#child.exitCode === null && this.#child.signalCode === null;
  }

  get stderr(): string {
    return this.#stderr;
  }

  /** SIGSTOP and SIGCONT pause and resume the process, as `docker pause` would. */
  signal(signal: "SIGTERM" | "SIGKILL" | "SIGSTOP" | "SIGCONT"): void {
    if (this.isRunning) this.#child.kill(signal);
  }

  /** The first line matching `predicate`; fails if the process exits or time runs out. */
  async waitForLine<T>(
    predicate: (line: unknown) => line is T,
    description: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    let found: T | undefined;
    await waitUntil(
      () => {
        found = this.lines.find(predicate);
        if (found === undefined && !this.isRunning) {
          throw new Error(`process exited before ${description}: ${this.#stderr}`);
        }
        return found !== undefined;
      },
      description,
      timeoutMs,
    );
    if (found === undefined) throw new Error(`no line for ${description}`);
    return found;
  }
}

/** Polls a condition with a deadline instead of sleeping for a guessed time. */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${String(timeoutMs)} ms waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
