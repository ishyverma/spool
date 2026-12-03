/** Tokens one model call may report in each direction; far above any context window. */
export const MAX_LLM_TOKENS = 100_000_000;

/**
 * The highest configurable price, USD per million tokens. With MAX_LLM_TOKENS it keeps one
 * call's cost under what steps.cost_usd (numeric(12,6)) holds: 2 × 10^8 tokens × $1,000/M
 * is $200,000.
 */
export const MAX_PRICE_PER_MILLION_USD = 1000;

/** USD per million tokens, by direction. */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
}

/** Prices by model name, as the operator configures them (SPOOL_LLM_PRICES). */
export type LlmPrices = ReadonlyMap<string, ModelPrice>;

export interface LlmUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * What one model call cost, rounded to the millionth of a dollar the database keeps, or
 * undefined when the model has no configured price. Priced by the engine, not the worker,
 * so one table governs every worker and a price change needs no deploy of agent code.
 */
export function llmCostUsd(prices: LlmPrices, usage: LlmUsage): number | undefined {
  const price = prices.get(usage.model);
  if (price === undefined) return undefined;
  const micros = Math.round(usage.inputTokens * price.input + usage.outputTokens * price.output);
  // price is per million tokens, so tokens × price is already in millionths of a dollar.
  return micros / 1_000_000;
}
