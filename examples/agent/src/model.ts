import Anthropic from "@anthropic-ai/sdk";
import { NonRetryableError } from "@spool/sdk";
import { SEARCH_TOOL } from "./tools.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;

export interface TurnRequest {
  readonly system: string;
  readonly messages: readonly MessageParam[];
  readonly tools: readonly Anthropic.Beta.BetaToolUnion[];
  /** Aborts when the run must stop on this worker, so a hung call does not outlive it. */
  readonly signal: AbortSignal;
}

/** One model response, in the shape the agent stores in its journal. */
export interface ModelTurn {
  readonly content: ContentBlock[];
  readonly stopReason: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What the agent needs from a model: one turn of a conversation with tools. */
export interface Model {
  turn(request: TurnRequest): Promise<ModelTurn>;
}

/** The default model for the agent: the current Opus. */
export const CLAUDE_MODEL = "claude-opus-5-5";

/**
 * Claude through the Anthropic SDK. Credentials come from the environment the SDK reads
 * (`ant auth login`, or ANTHROPIC_API_KEY). Declined requests fall back server-side to the
 * model Anthropic recommends for the refusal's category (`fallbacks: "default"`).
 *
 * Errors: the SDK retries transient ones itself (2 retries); what still fails is thrown so
 * Spool retries the step with backoff, except errors that a retry cannot fix (a bad
 * request, bad credentials, no access), which fail the step for good.
 */
export class ClaudeModel implements Model {
  constructor(
    private readonly client: Anthropic = new Anthropic(),
    private readonly model: string = CLAUDE_MODEL,
  ) {}

  async turn(request: TurnRequest): Promise<ModelTurn> {
    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await this.client.beta.messages.create(
        {
          model: this.model,
          max_tokens: 16_000,
          system: request.system,
          tools: [...request.tools],
          messages: [...request.messages],
          output_config: { effort: "medium" },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal: request.signal },
      );
    } catch (error) {
      if (
        error instanceof Anthropic.BadRequestError ||
        error instanceof Anthropic.AuthenticationError ||
        error instanceof Anthropic.PermissionDeniedError ||
        error instanceof Anthropic.NotFoundError
      ) {
        throw new NonRetryableError(`the model request was refused: ${error.message}`, {
          cause: error,
        });
      }
      throw error;
    }
    return {
      content: response.content,
      stopReason: response.stop_reason,
      // The model that served the turn, which a fallback can change.
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }
}

/**
 * A stand-in for Claude that needs no key and costs nothing: it searches the notes once
 * for the topic, then writes a report from what came back. Deterministic, so tests and the
 * demo can check every step; its token counts are a rough estimate from text length.
 */
export class ScriptedModel implements Model {
  static readonly NAME = "scripted-model";

  turn(request: TurnRequest): Promise<ModelTurn> {
    request.signal.throwIfAborted();
    const results = toolResultTexts(request.messages);
    const prompt = JSON.stringify(request.messages);
    const content: ContentBlock[] =
      results.length === 0
        ? [
            {
              type: "tool_use",
              id: `toolu_scripted_${String(request.messages.length)}`,
              name: SEARCH_TOOL,
              input: { query: firstUserText(request.messages) },
              caller: { type: "direct" },
            },
          ]
        : [
            {
              type: "text",
              text: `Report: ${results.join(" ")}`,
              citations: null,
            },
          ];
    return Promise.resolve({
      content,
      stopReason: results.length === 0 ? "tool_use" : "end_turn",
      model: ScriptedModel.NAME,
      inputTokens: Math.ceil(prompt.length / 4),
      outputTokens: Math.ceil(JSON.stringify(content).length / 4),
    });
  }
}

function firstUserText(messages: readonly MessageParam[]): string {
  const first = messages[0];
  if (first === undefined) return "";
  return typeof first.content === "string" ? first.content : "";
}

function toolResultTexts(messages: readonly MessageParam[]): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    const { content } = message;
    if (content === undefined || typeof content === "string") continue;
    for (const block of content) {
      if (block.type === "tool_result" && typeof block.content === "string")
        texts.push(block.content);
    }
  }
  return texts;
}
