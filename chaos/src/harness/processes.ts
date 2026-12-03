import { spawn, type ChildProcess } from "node:child_process";

/**
 * Every child a harness started that is still running. When the harness process exits, by
 * returning or after an uncaught exception, its children are killed with it: otherwise an
 * engine and its workers outlive a crashed harness and keep polling a benchmark database
 * for hours (seen after a harness crash). Signals are covered by killChildrenOnSignals;
 * only a SIGKILL of the harness, which no process can act on, still leaves them behind.
 */
const running = new Set<ChildProcess>();
let cleanupInstalled = false;

function killAllChildren(): void {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
}

function installCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  // "exit" runs after uncaught exceptions too; it may only do synchronous work, and kill is.
  process.on("exit", killAllChildren);
}

/**
 * For command-line harnesses (make bench, make chaos-long, make demo): Ctrl+C or SIGTERM
 * kills the children and exits. Node's default for those signals skips "exit", so without
 * this an interrupted harness would orphan its engine and workers. Not installed by
 * default, so test runners keep their own signal handling.
 */
export function killChildrenOnSignals(): void {
  installCleanup();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      killAllChildren();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
}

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
    installCleanup();
    const child = this.#child;
    running.add(child);
    child.once("exit", () => running.delete(child));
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
