// Cost per model call from the token counts the API reports, at list price.
// Prices in USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (read 2026-12-18). Cache writes are priced at the 5-minute rate.

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

/** Throws for a model without a price, so the cost cap can never silently be zero. */
export function costUsd(model: string, usage: TokenUsage): number {
  const price = PRICES[model];
  if (!price) throw new Error(`No price for model "${model}". Add it to src/cost.ts before using it.`);
  return (
    (usage.inputTokens * price.input +
      usage.outputTokens * price.output +
      usage.cacheReadTokens * price.cacheRead +
      usage.cacheWriteTokens * price.cacheWrite) /
    1_000_000
  );
}

export interface Totals extends TokenUsage {
  modelCalls: number;
  costUsd: number;
  latencyMs: number;
}

export function emptyTotals(): Totals {
  return { modelCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, latencyMs: 0 };
}

export function addUsage(totals: Totals, model: string, usage: TokenUsage, latencyMs: number): number {
  const cost = costUsd(model, usage);
  totals.modelCalls += 1;
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.cacheReadTokens += usage.cacheReadTokens;
  totals.cacheWriteTokens += usage.cacheWriteTokens;
  totals.costUsd += cost;
  totals.latencyMs += latencyMs;
  return cost;
}
