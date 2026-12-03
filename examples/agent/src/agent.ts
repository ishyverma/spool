import type Anthropic from "@anthropic-ai/sdk";
import { workflow, type Duration, type Workflow, type WorkflowContext } from "@spool/sdk";
import { END, runGraph, type Graph } from "./graph.js";
import type { Model } from "./model.js";
import { runTool, TOOLS, type Publisher } from "./tools.js";

export const RESEARCH_AGENT = "research-agent";
/** The event a reviewer sends to approve or reject a report: `{ runId, approved }`. */
export const APPROVAL_EVENT = "report-approval";

const SYSTEM_PROMPT =
  "You research engineering topics using the search_notes tool, then write a short report " +
  "(at most 150 words) grounded only in what the notes say. Search before you write.";

export interface ResearchInput {
  readonly topic: string;
}

export type Decision = "approved" | "rejected" | "expired" | "no-report";

export interface ResearchResult {
  readonly topic: string;
  readonly report: string | null;
  readonly decision: Decision;
  /** Where the report was published, when it was approved. */
  readonly publishedAt: string | null;
}

interface ResearchState {
  readonly topic: string;
  readonly messages: readonly Anthropic.Beta.BetaMessageParam[];
  readonly report: string | null;
  readonly decision: Decision | null;
  readonly publishedAt: string | null;
}

/** A model turn as the journal keeps it: the response content and why it stopped. */
interface StoredTurn {
  readonly content: Anthropic.Beta.BetaContentBlock[];
  readonly stopReason: string | null;
}

export interface ResearchAgentOptions {
  readonly model: Model;
  readonly publisher: Publisher;
  /** How long a report waits for a reviewer before it expires unpublished. */
  readonly approvalTimeout: Duration;
  /** Graph node runs before the run is failed as runaway. Default 24 (about 10 tool rounds). */
  readonly maxSteps?: number;
}

/**
 * The graph, LangGraph-style:
 *
 *   agent ──tool_use──▶ tools ──▶ agent      (loop while the model calls tools)
 *   agent ──done──▶ review ──approved──▶ publish ──▶ END
 *                          ──rejected / expired──▶ END
 *
 * Each model call is a ctx.llm step, each tool call a ctx.step, the review a
 * ctx.waitForEvent, and the publication a step that passes ctx.idempotencyKey to the
 * publisher. A run killed anywhere replays to the same point with no model call, tool
 * call or publication repeated once recorded.
 */
function researchGraph(options: ResearchAgentOptions): Graph<ResearchState, WorkflowContext> {
  return {
    start: "agent",
    maxSteps: options.maxSteps ?? 24,
    nodes: {
      async agent(ctx, state, visit) {
        const turn = await ctx.llm<StoredTurn>(`agent#${String(visit)}`, async () => {
          const response = await options.model.turn({
            system: SYSTEM_PROMPT,
            messages: state.messages,
            tools: TOOLS,
            signal: ctx.signal,
          });
          return {
            output: { content: response.content, stopReason: response.stopReason },
            model: response.model,
            inputTokens: response.inputTokens,
            outputTokens: response.outputTokens,
          };
        });
        const messages = [...state.messages, { role: "assistant" as const, content: turn.content }];
        if (turn.stopReason === "tool_use" || turn.stopReason === "pause_turn") {
          return {
            state: { ...state, messages },
            next: turn.stopReason === "tool_use" ? "tools" : "agent",
          };
        }
        // end_turn, max_tokens or refusal: whatever text came back is the report, if any.
        const report = textOf(turn.content);
        if (report === null) {
          return { state: { ...state, messages, decision: "no-report" }, next: END };
        }
        return { state: { ...state, messages, report }, next: "review" };
      },

      async tools(ctx, state, visit) {
        const last = state.messages.at(-1);
        const calls =
          last?.role === "assistant" && Array.isArray(last.content)
            ? last.content.filter((block) => block.type === "tool_use")
            : [];
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const [index, call] of calls.entries()) {
          const outcome = await ctx.step(
            `tool#${String(visit)}.${String(index)}:${call.name}`,
            () => runTool(call.name, call.input),
          );
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: outcome.content,
            ...(outcome.isError ? { is_error: true } : {}),
          });
        }
        // All results of one turn go back in one message, as the API expects.
        const messages = [...state.messages, { role: "user" as const, content: results }];
        return { state: { ...state, messages }, next: "agent" };
      },

      async review(ctx, state) {
        // Untyped on purpose: the payload is whatever the reviewer sent; only true approves.
        const answer = await ctx.waitForEvent(
          APPROVAL_EVENT,
          { runId: ctx.runId },
          { timeout: options.approvalTimeout },
        );
        if (answer === null) return { state: { ...state, decision: "expired" }, next: END };
        if (answer.approved === true)
          return { state: { ...state, decision: "approved" }, next: "publish" };
        return { state: { ...state, decision: "rejected" }, next: END };
      },

      async publish(ctx, state) {
        const report = state.report ?? "";
        const { location } = await ctx.step("publish", () =>
          options.publisher.publish(
            { runId: ctx.runId, topic: state.topic, text: report },
            ctx.idempotencyKey,
          ),
        );
        return { state: { ...state, publishedAt: location }, next: END };
      },
    },
  };
}

/** The research agent as a Spool workflow. */
export function researchAgent(options: ResearchAgentOptions): Workflow<ResearchInput> {
  const graph = researchGraph(options);
  return workflow(RESEARCH_AGENT, async (ctx, input: ResearchInput): Promise<ResearchResult> => {
    const final = await runGraph(ctx, graph, {
      topic: input.topic,
      messages: [{ role: "user", content: input.topic }],
      report: null,
      decision: null,
      publishedAt: null,
    });
    return {
      topic: final.topic,
      report: final.report,
      decision: final.decision ?? "no-report",
      publishedAt: final.publishedAt,
    };
  });
}

function textOf(content: readonly Anthropic.Beta.BetaContentBlock[]): string | null {
  const text = content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text === "" ? null : text;
}
