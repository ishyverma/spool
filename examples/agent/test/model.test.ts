import Anthropic from "@anthropic-ai/sdk";
import { NonRetryableError } from "@spool/sdk";
import { describe, expect, it } from "vitest";
import { CLAUDE_MODEL, ClaudeModel, ScriptedModel } from "../src/model.js";
import { runTool, SEARCH_TOOL, searchNotes, TOOLS } from "../src/tools.js";

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/** A Claude client whose HTTP calls are answered locally: no network, no key, no cost. */
function fakeClaude(status: number, body: unknown) {
  const sent: Sent[] = [];
  const client = new Anthropic({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: (input, init) => {
      sent.push({
        url: input instanceof Request ? input.url : String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >,
      });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
  return { client, sent };
}

const request = {
  system: "s",
  messages: [{ role: "user" as const, content: "fencing" }],
  tools: TOOLS,
  signal: new AbortController().signal,
};

describe("ClaudeModel", () => {
  it("calls the current Opus with the tools and server-side fallbacks, and returns the usage", async () => {
    const { client, sent } = fakeClaude(200, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: CLAUDE_MODEL,
      content: [{ type: "text", text: "a report", citations: null }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 30 },
    });

    const turn = await new ClaudeModel(client).turn(request);

    expect(turn).toMatchObject({
      content: [{ type: "text", text: "a report" }],
      stopReason: "end_turn",
      model: CLAUDE_MODEL,
      inputTokens: 120,
      outputTokens: 30,
    });
    const [call] = sent;
    expect(call?.url).toContain("/v1/messages");
    expect(call?.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(call?.body).toMatchObject({
      model: CLAUDE_MODEL,
      fallbacks: "default",
      system: "s",
      tools: [{ name: SEARCH_TOOL }],
    });
  });

  it("fails for good on a request the API refuses as invalid", async () => {
    const { client } = fakeClaude(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "bad" },
    });
    await expect(new ClaudeModel(client).turn(request)).rejects.toBeInstanceOf(NonRetryableError);
  });

  it("leaves an overloaded API retryable, for Spool to try again later", async () => {
    const { client } = fakeClaude(529, {
      type: "error",
      error: { type: "overloaded_error", message: "busy" },
    });
    const error: unknown = await new ClaudeModel(client).turn(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Anthropic.APIError);
    expect(error).not.toBeInstanceOf(NonRetryableError);
  });
});

describe("ScriptedModel", () => {
  it("searches first, then writes a report from the results", async () => {
    const model = new ScriptedModel();
    const first = await model.turn(request);
    expect(first.stopReason).toBe("tool_use");
    expect(first.content[0]).toMatchObject({
      type: "tool_use",
      name: SEARCH_TOOL,
      input: { query: "fencing" },
    });

    const second = await model.turn({
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant", content: first.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "notes" }] },
      ],
    });
    expect(second).toMatchObject({
      stopReason: "end_turn",
      content: [{ type: "text", text: "Report: notes" }],
    });
  });
});

describe("tools", () => {
  it("finds the notes that match the query, best first", () => {
    expect(searchNotes("fencing token lease")).toMatch(/^Leases and fencing:/);
    expect(searchNotes("zebra")).toBe("No notes match that query.");
  });

  it("answers an unknown tool or bad input as a tool error the model can correct", () => {
    expect(runTool("delete_everything", {})).toMatchObject({ isError: true });
    expect(runTool(SEARCH_TOOL, { query: "" })).toMatchObject({ isError: true });
    expect(runTool(SEARCH_TOOL, { query: "durable" })).toMatchObject({ isError: false });
  });
});
