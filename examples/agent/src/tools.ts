import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

/**
 * A small, fixed knowledge base the search tool reads, so the agent runs offline and its
 * tests are deterministic. A real deployment would put web search or a vector store here;
 * nothing else in the agent would change.
 */
const NOTES: readonly { readonly title: string; readonly text: string }[] = [
  {
    title: "SKIP LOCKED queues",
    text: "Postgres FOR UPDATE SKIP LOCKED lets many workers claim different rows without waiting on each other; ordering becomes approximate rather than strict FIFO.",
  },
  {
    title: "Leases and fencing",
    text: "A lease gives one worker a task for a limited time; a fencing token, incremented on every claim, makes a late worker's writes fail instead of overwriting newer work.",
  },
  {
    title: "Idempotency keys",
    text: "Retries are only safe when side effects are idempotent: a stable key per operation lets an external API apply a repeated request once.",
  },
  {
    title: "Durable execution",
    text: "Durable execution checkpoints each step of a long workflow so that a crash resumes from the last completed step instead of starting over.",
  },
  {
    title: "LISTEN/NOTIFY",
    text: "Postgres LISTEN/NOTIFY gives low-latency wake-ups, but notifications are lost on disconnect, so a polling fallback is still needed for correctness.",
  },
];

export const SEARCH_TOOL = "search_notes";

/** The tools the agent offers the model. */
export const TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  {
    name: SEARCH_TOOL,
    description:
      "Search the engineering notes on queues, durability and Postgres. Returns the best matching notes as text. Call it once per distinct question.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to search for, such as 'fencing lease'." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    strict: true,
  },
];

/** The notes matching most words of the query, best first, at most three. */
export function searchNotes(query: string): string {
  const words = new Set(query.toLowerCase().match(/[a-z0-9/]+/g) ?? []);
  const scored = NOTES.map((note) => {
    const text = `${note.title} ${note.text}`.toLowerCase();
    return { note, score: [...words].filter((word) => text.includes(word)).length };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (scored.length === 0) return "No notes match that query.";
  return scored.map(({ note }) => `${note.title}: ${note.text}`).join("\n\n");
}

export interface ToolOutcome {
  readonly content: string;
  readonly isError: boolean;
}

/**
 * Runs one tool call the model made. Bad input is answered as a tool error, which the
 * model can correct, rather than failing the run.
 */
export function runTool(name: string, input: unknown): ToolOutcome {
  if (name !== SEARCH_TOOL) return { content: `Unknown tool "${name}".`, isError: true };
  const query =
    typeof input === "object" && input !== null && "query" in input ? input.query : undefined;
  if (typeof query !== "string" || query.trim() === "") {
    return { content: "search_notes needs a non-empty string `query`.", isError: true };
  }
  return { content: searchNotes(query), isError: false };
}

export interface Report {
  readonly runId: string;
  readonly topic: string;
  readonly text: string;
}

/** Where an approved report goes. Implementations must apply each idempotency key once. */
export interface Publisher {
  publish(report: Report, idempotencyKey: string): Promise<{ readonly location: string }>;
}

/**
 * Publishes a report as a Markdown file named after the idempotency key. Creating the file
 * is exclusive, so a step that runs again after a crash finds the file and returns it
 * instead of writing a second copy: the effect happens once.
 */
export class FilePublisher implements Publisher {
  constructor(private readonly directory: string) {}

  async publish(report: Report, idempotencyKey: string): Promise<{ readonly location: string }> {
    await mkdir(this.directory, { recursive: true });
    const location = join(this.directory, `${idempotencyKey.replaceAll(/[^\w-]/g, "_")}.md`);
    const body = `# ${report.topic}\n\nRun ${report.runId}\n\n${report.text}\n`;
    try {
      await writeFile(location, body, { flag: "wx" });
    } catch (error) {
      // EEXIST: an earlier try of this step already published it; nothing more to do.
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    return { location };
  }
}
