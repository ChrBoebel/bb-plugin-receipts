import { totalInputTokens, type UsageCostSource, type UsageRecord } from "./types";

interface TokenRate {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadCostPerToken: number;
  cacheCreationCostPerToken: number;
  cacheCreation1hCostPerToken: number;
}

interface ModelRate {
  base: TokenRate;
  longContext: { above: number; rate: TokenRate }[];
}

export type RateTable = Map<string, ModelRate>;

function nonNegativeFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function fullModelName(model: string): string {
  return model.trim().toLowerCase();
}

export function normalizeModelName(model: string): string {
  const trimmed = fullModelName(model);
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/** Local/non-billed Claude placeholders — drop from usage entirely. */
export function isIgnoredUsageModel(model: string): boolean {
  const normalized = normalizeModelName(model);
  return normalized === "synthetic" || normalized === "<synthetic>";
}

function readTokenRate(
  entry: Record<string, unknown>,
  suffix = "",
  base?: TokenRate,
): TokenRate | null {
  const input = nonNegativeFiniteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = nonNegativeFiniteNumber(entry[`output_cost_per_token${suffix}`]);
  if (input === null && output === null) return null;

  const inputCostPerToken = input ?? base?.inputCostPerToken;
  const outputCostPerToken = output ?? base?.outputCostPerToken;
  if (inputCostPerToken === undefined || outputCostPerToken === undefined) return null;

  const cacheCreationCostPerToken =
    nonNegativeFiniteNumber(entry[`cache_creation_input_token_cost${suffix}`]) ??
    base?.cacheCreationCostPerToken ??
    inputCostPerToken;
  return {
    inputCostPerToken,
    outputCostPerToken,
    cacheReadCostPerToken:
      nonNegativeFiniteNumber(entry[`cache_read_input_token_cost${suffix}`]) ??
      base?.cacheReadCostPerToken ??
      inputCostPerToken,
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken:
      nonNegativeFiniteNumber(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ??
      base?.cacheCreation1hCostPerToken ??
      cacheCreationCostPerToken,
  };
}

export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const entries: Array<{ name: string; rate: ModelRate }> = [];
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const base = readTokenRate(entry);
    if (base === null) continue;
    const normalizedName = fullModelName(name);
    if (normalizedName.length === 0) continue;
    const longContext: ModelRate["longContext"] = [];
    for (const threshold of [272, 100]) {
      const rate = readTokenRate(entry, `_above_${threshold}k_tokens`, base);
      if (rate !== null) longContext.push({ above: threshold * 1_000, rate });
    }
    entries.push({ name: normalizedName, rate: { base, longContext } });
  }

  // Keep provider-qualified rates distinct. A suffix alias is only safe when
  // LiteLLM has one rate for it (or a bare entry specifies the default).
  for (const { name, rate } of entries) table.set(name, rate);
  const aliases = new Map<string, ModelRate | null>();
  for (const { name, rate } of entries) {
    const alias = normalizeModelName(name);
    if (alias === name || table.has(alias)) continue;
    const existing = aliases.get(alias);
    if (existing === undefined) {
      aliases.set(alias, rate);
    } else if (
      existing !== null &&
      JSON.stringify(existing) !== JSON.stringify(rate)
    ) {
      aliases.set(alias, null);
    }
  }
  for (const [alias, rate] of aliases) {
    if (rate !== null) table.set(alias, rate);
  }
  return table;
}

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  const full = fullModelName(model);
  const normalized = normalizeModelName(full);
  if (full.length === 0 || UNPRICEABLE_MODELS.has(normalized)) {
    return null;
  }
  return table.get(full) ?? table.get(normalized) ?? null;
}

export function priceUsage(
  table: RateTable,
  { model, totals, reportedCostUsd, estimatedCostUsd, cacheCreation1hTokens = 0 }: Pick<
    UsageRecord,
    "model" | "totals" | "reportedCostUsd" | "estimatedCostUsd" | "cacheCreation1hTokens"
  >,
): { costUsd: number; costSource: UsageCostSource; cacheSavingsUsd: number } {
  const reported =
    reportedCostUsd !== null &&
    Number.isFinite(reportedCostUsd) &&
    reportedCostUsd >= 0 &&
    reportedCostUsd <= Number.MAX_SAFE_INTEGER;
  const estimated = nonNegativeFiniteNumber(estimatedCostUsd);
  const recorded = reported
    ? { costUsd: reportedCostUsd, costSource: "providerReported" as const }
    : estimated !== null
      ? { costUsd: estimated, costSource: "sourceEstimated" as const }
      : null;
  const fallback = { ...(recorded ?? { costUsd: 0, costSource: "unpriced" as const }), cacheSavingsUsd: 0 };

  const modelRate = lookupRate(table, model);
  if (
    modelRate === null ||
    !Object.values(totals).every((value) => Number.isSafeInteger(value) && value >= 0)
  ) {
    return fallback;
  }
  const inputTokens = totalInputTokens(totals);
  const rate = modelRate.longContext.find(({ above }) => inputTokens > above)?.rate ??
    modelRate.base;
  const cacheCost =
    totals.cachedInputTokens * rate.cacheReadCostPerToken +
    (totals.cacheCreationTokens - cacheCreation1hTokens) * rate.cacheCreationCostPerToken +
    cacheCreation1hTokens * rate.cacheCreation1hCostPerToken;
  const modelCost =
    totals.uncachedInputTokens * rate.inputCostPerToken +
    cacheCost +
    totals.outputTokens * rate.outputCostPerToken;
  if (!Number.isFinite(modelCost) || modelCost < 0) return fallback;

  const cacheSavingsUsd =
    (totals.cachedInputTokens + totals.cacheCreationTokens) * rate.inputCostPerToken -
    cacheCost;
  return recorded
    ? { ...recorded, cacheSavingsUsd }
    : { costUsd: modelCost, costSource: "modelPriced", cacheSavingsUsd };
}

export const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
