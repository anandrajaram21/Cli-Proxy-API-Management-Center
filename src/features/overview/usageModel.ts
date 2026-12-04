import type { UsageSummary, UsageSeriesRow } from '@/services/api/usageCollector';

export type UsageRange = '24h' | '7d' | '30d' | '90d';
export type UsageMetric = 'cost' | 'tokens';

export const USAGE_RANGES: readonly UsageRange[] = ['24h', '7d', '30d', '90d'];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface RangeWindow {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  bucketMs: number;
}

/** Hourly buckets for the past day; local-midnight day buckets otherwise, ending today. */
export function rangeWindow(range: UsageRange, now: number = Date.now()): RangeWindow {
  if (range === '24h') {
    const to = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
    return { from: to - 24 * HOUR_MS, to, bucket: 'hour', bucketMs: HOUR_MS };
  }
  const days = range === '7d' ? 7 : range === '30d' ? 30 : 90;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const to = midnight.getTime() + DAY_MS;
  return { from: to - days * DAY_MS, to, bucket: 'day', bucketMs: DAY_MS };
}

/** USD per million tokens. `cacheWrite` is the 5-minute cache write rate. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const claudePrice = (input: number, output: number, cacheRead = input / 10): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
});

const apiPrice = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite = input
): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

/**
 * API list prices, used to estimate what subscription traffic would cost on the API.
 * Matched by model-name prefix, longest first. Models without a price show no cost.
 */
const MODEL_PRICES: Array<[prefix: string, price: ModelPrice]> = [
  ['claude-fable-5-2', claudePrice(8, 40, 0.2)],
  ['claude-mythos-5-2', claudePrice(8, 40, 0.2)],
  ['claude-fable-5-1', claudePrice(10, 50)],
  ['claude-mythos-5-1', claudePrice(10, 50)],
  ['claude-fable-5', claudePrice(10, 50)],
  ['claude-opus-5-5', claudePrice(4, 20, 0.2)],
  ['claude-opus-5', claudePrice(5, 25)],
  ['claude-opus-4-8', claudePrice(5, 25)],
  ['claude-opus-4-7', claudePrice(5, 25)],
  ['claude-opus-4-6', claudePrice(5, 25)],
  ['claude-opus-4-5', claudePrice(5, 25)],
  ['claude-opus-4', claudePrice(15, 75)],
  ['claude-sonnet-5-5', claudePrice(2, 10, 0.1)],
  ['claude-sonnet-5', claudePrice(2, 10)],
  ['claude-sonnet-4', claudePrice(3, 15)],
  ['claude-haiku-5-5', claudePrice(0.1, 0.5)],
  ['claude-haiku-4-5', claudePrice(1, 5)],
  // Gemini / Antigravity
  ['gemini-4-argon', apiPrice(4, 20, 0.2)],
  ['gemini-4-carbon', apiPrice(4, 20, 0.2)],
  ['gemini-4-neon', apiPrice(3, 15, 0.15)],
  ['gemini-4-hydrogen', apiPrice(1.5, 7.5, 0.075)],
  ['gemini-2.5-pro', apiPrice(1.25, 10, 0.125)],
  ['gemini-2.5-flash', apiPrice(0.3, 2.5, 0.03)],
  // xAI Grok
  ['grok-4.7', apiPrice(2, 6, 0.5)],
  ['grok-4.6', apiPrice(2, 6, 0.5)],
  ['grok-4.5', apiPrice(2, 6, 0.3)],
  ['grok-4.3', apiPrice(1.25, 2.5, 0.2)],
  // OpenAI / Codex
  ['gpt-5.6-sol-disc', apiPrice(4, 20, 0.4, 5)],
  ['gpt-5.6-terra', apiPrice(2, 12, 0.2, 2.5)],
  ['gpt-5.6-luna', apiPrice(0.2, 1.2, 0.02, 0.25)],
  ['gpt-5.5', apiPrice(5, 30, 0.5)],
  ['gpt-5.4-mini', apiPrice(0.75, 4.5, 0.075)],
  ['gpt-5.4-nano', apiPrice(0.2, 1.25, 0.02)],
  ['gpt-5.4', apiPrice(2.5, 15, 0.25)],
  ['gpt-5.3-codex', apiPrice(1.75, 14, 0.175)],
  ['gpt-5.2-codex', apiPrice(1.75, 14, 0.175)],
  ['gpt-5.1-codex', apiPrice(1.25, 10, 0.125)],
  ['gpt-5-codex', apiPrice(1.25, 10, 0.125)],
  ['gpt-5', apiPrice(1.25, 10, 0.125)],
];

const SORTED_PRICES = [...MODEL_PRICES].sort((a, b) => b[0].length - a[0].length);

export function priceForModel(model: string): ModelPrice | null {
  const name = model.trim().toLowerCase().replace(/^.*\//, '');
  return SORTED_PRICES.find(([prefix]) => name.startsWith(prefix))?.[1] ?? null;
}

export interface TokenTotals {
  requests: number;
  failed: number;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  unclassified: number;
  total: number;
}

export const emptyTotals = (): TokenTotals => ({
  requests: 0,
  failed: 0,
  uncached: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
  unclassified: 0,
  total: 0,
});

const addRow = (target: TokenTotals, row: UsageSeriesRow) => {
  target.requests += row.requests;
  target.failed += row.failed;
  target.uncached += row.uncached;
  target.cacheRead += row.cache_read;
  target.cacheWrite += row.cache_write;
  target.output += row.output;
  target.reasoning += row.reasoning;
  target.unclassified += row.unclassified;
  target.total += row.total;
};

/** Estimated API cost in USD, or null when the model has no known price. */
export function costOf(model: string, totals: TokenTotals): number | null {
  const price = priceForModel(model);
  if (!price) return null;
  return (
    (totals.uncached * price.input +
      totals.cacheRead * price.cacheRead +
      totals.cacheWrite * price.cacheWrite +
      totals.output * price.output) /
    1_000_000
  );
}

/** What the cache reads would have cost as uncached input, minus what they did cost. */
export function cacheSavingsOf(model: string, totals: TokenTotals): number {
  const price = priceForModel(model);
  if (!price) return 0;
  return (totals.cacheRead * (price.input - price.cacheRead)) / 1_000_000;
}

export interface ProviderSummary {
  provider: string;
  sessions: number;
  totals: TokenTotals;
  cost: number;
  hasUnpriced: boolean;
}

export interface ModelSummary {
  provider: string;
  model: string;
  totals: TokenTotals;
  cost: number | null;
}

export interface SeriesPoint {
  t: number;
  /** Per provider, in the selected metric. */
  values: Record<string, number>;
}

export interface UsageOverview {
  totals: TokenTotals;
  cost: number;
  cacheSavings: number;
  sessions: number;
  providers: ProviderSummary[];
  models: ModelSummary[];
  series: { tokens: SeriesPoint[]; cost: SeriesPoint[] };
  unpricedModels: string[];
}

/** Folds collector rows into the totals, rankings and per-provider series the page draws. */
export function buildUsageOverview(summary: UsageSummary, window: RangeWindow): UsageOverview {
  const totals = emptyTotals();
  const providers = new Map<string, ProviderSummary>();
  const models = new Map<string, ModelSummary>();
  const tokenBuckets = new Map<number, Record<string, number>>();
  const costBuckets = new Map<number, Record<string, number>>();
  const unpriced = new Set<string>();
  let cost = 0;
  let cacheSavings = 0;

  for (const row of summary.series) {
    addRow(totals, row);

    let provider = providers.get(row.provider);
    if (!provider) {
      provider = {
        provider: row.provider,
        sessions: summary.sessions.by_provider[row.provider] ?? 0,
        totals: emptyTotals(),
        cost: 0,
        hasUnpriced: false,
      };
      providers.set(row.provider, provider);
    }
    addRow(provider.totals, row);

    const modelKey = `${row.provider}\u0000${row.model}`;
    let model = models.get(modelKey);
    if (!model) {
      model = { provider: row.provider, model: row.model, totals: emptyTotals(), cost: 0 };
      models.set(modelKey, model);
    }
    addRow(model.totals, row);

    const rowTotals = emptyTotals();
    addRow(rowTotals, row);
    const rowCost = costOf(row.model, rowTotals);
    if (rowCost === null) {
      unpriced.add(row.model);
      provider.hasUnpriced = true;
      model.cost = null;
    } else {
      cost += rowCost;
      provider.cost += rowCost;
      if (model.cost !== null) model.cost += rowCost;
      cacheSavings += cacheSavingsOf(row.model, rowTotals);
    }

    // Match by position, not timestamp: a DST change shifts local midnights by an hour.
    const index = Math.round((row.t - window.from) / window.bucketMs);
    const tokenBucket = tokenBuckets.get(index) ?? {};
    tokenBucket[row.provider] = (tokenBucket[row.provider] ?? 0) + row.total;
    tokenBuckets.set(index, tokenBucket);
    const costBucket = costBuckets.get(index) ?? {};
    costBucket[row.provider] = (costBucket[row.provider] ?? 0) + (rowCost ?? 0);
    costBuckets.set(index, costBucket);
  }

  // Every bucket in the window gets a point, so quiet periods draw as zero instead of a gap.
  const fill = (buckets: Map<number, Record<string, number>>): SeriesPoint[] => {
    const count = Math.round((window.to - window.from) / window.bucketMs);
    return Array.from({ length: count }, (_, index) => ({
      t: window.from + index * window.bucketMs,
      values: buckets.get(index) ?? {},
    }));
  };

  return {
    totals,
    cost,
    cacheSavings,
    sessions: summary.sessions.total,
    providers: [...providers.values()].sort((a, b) => b.totals.total - a.totals.total),
    models: [...models.values()].sort((a, b) => b.totals.total - a.totals.total),
    series: { tokens: fill(tokenBuckets), cost: fill(costBuckets) },
    unpricedModels: [...unpriced].sort(),
  };
}

export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return '<$0.01';
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatShare(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%';
  const share = (part / whole) * 100;
  if (share < 0.1) return '<0.1%';
  return `${share.toFixed(1)}%`;
}
