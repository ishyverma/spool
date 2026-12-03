import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  llmCostUsd,
  MAX_LLM_TOKENS,
  MAX_PRICE_PER_MILLION_USD,
  type LlmPrices,
} from "../../src/domain/llm.js";

const prices: LlmPrices = new Map([
  ["claude-sonnet-5-5", { input: 3, output: 15 }],
  ["free-model", { input: 0, output: 0 }],
]);

describe("llmCostUsd", () => {
  it("prices input and output tokens per million", () => {
    expect(
      llmCostUsd(prices, { model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 200 }),
    ).toBe(0.006);
  });

  it("is undefined for a model without a price, and 0 for a free one", () => {
    expect(
      llmCostUsd(prices, { model: "unknown", inputTokens: 5, outputTokens: 5 }),
    ).toBeUndefined();
    expect(llmCostUsd(prices, { model: "free-model", inputTokens: 5, outputTokens: 5 })).toBe(0);
  });

  it("rounds to whole millionths of a dollar, what steps.cost_usd keeps", () => {
    expect(
      llmCostUsd(prices, { model: "claude-sonnet-5-5", inputTokens: 1, outputTokens: 0 }),
    ).toBe(0.000003);
    expect(
      llmCostUsd(new Map([["m", { input: 0.1, output: 0 }]]), {
        model: "m",
        inputTokens: 7,
        outputTokens: 0,
      }),
    ).toBe(0.000001);
  });

  it("never exceeds what numeric(12,6) holds, and grows with tokens", () => {
    const top = new Map([
      ["m", { input: MAX_PRICE_PER_MILLION_USD, output: MAX_PRICE_PER_MILLION_USD }],
    ]);
    expect(
      llmCostUsd(top, { model: "m", inputTokens: MAX_LLM_TOKENS, outputTokens: MAX_LLM_TOKENS }),
    ).toBeLessThan(1_000_000);
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX_LLM_TOKENS - 1 }),
        fc.integer({ min: 0, max: MAX_LLM_TOKENS }),
        (inputTokens, outputTokens) => {
          const usage = { model: "claude-sonnet-5-5", inputTokens, outputTokens };
          const more = { ...usage, inputTokens: inputTokens + 1 };
          expect(llmCostUsd(prices, more) ?? 0).toBeGreaterThanOrEqual(
            llmCostUsd(prices, usage) ?? 0,
          );
        },
      ),
    );
  });
});
