import { describe, expect, test } from 'bun:test';
import { normalizeUsageSummary, type UsageSeriesRow } from '../src/services/api/usageCollector';
import {
  buildUsageOverview,
  costOf,
  emptyTotals,
  formatShare,
  formatUsd,
  priceForModel,
  rangeWindow,
} from '../src/features/overview/usageModel';

const HOUR = 3_600_000;
const DAY = 86_400_000;

const row = (overrides: Partial<UsageSeriesRow>): UsageSeriesRow => ({
  t: 0,
  provider: 'claude',
  model: 'claude-opus-5-5',
  requests: 1,
  failed: 0,
  uncached: 0,
  cache_read: 0,
  cache_write: 0,
  output: 0,
  reasoning: 0,
  unclassified: 0,
  total: 0,
  ...overrides,
});

describe('rangeWindow', () => {
  test('past 24h uses 24 hourly buckets ending after the current hour', () => {
    const now = Date.UTC(2026, 11, 4, 10, 30);
    const window = rangeWindow('24h', now);
    expect(window.bucket).toBe('hour');
    expect(window.to).toBe(Date.UTC(2026, 11, 4, 11));
    expect((window.to - window.from) / HOUR).toBe(24);
  });

  test('day ranges start at local midnight and include today', () => {
    const now = new Date(2026, 11, 4, 15, 0).getTime();
    const window = rangeWindow('7d', now);
    expect(window.bucket).toBe('day');
    expect(window.to).toBe(new Date(2026, 11, 5).getTime());
    expect(Math.round((window.to - window.from) / DAY)).toBe(7);
  });
});

describe('pricing', () => {
  test('matches the longest prefix and strips provider prefixes', () => {
    expect(priceForModel('claude-opus-5-5')?.input).toBe(4);
    expect(priceForModel('claude-opus-5')?.input).toBe(5);
    expect(priceForModel('anthropic/claude-sonnet-5-5')?.cacheRead).toBe(0.1);
    expect(priceForModel('claude-haiku-4-5-20251001')?.output).toBe(5);
    expect(priceForModel('gemini-4-neon-high')?.input).toBe(3);
    expect(priceForModel('grok-4.6-build')?.output).toBe(6);
    expect(priceForModel('gpt-5.4-mini')?.input).toBe(0.75);
    expect(priceForModel('unpriced-custom-model')).toBeNull();
  });

  test('costs each token bucket at its own rate', () => {
    const totals = {
      ...emptyTotals(),
      uncached: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 1_000_000,
      output: 1_000_000,
    };
    // Opus 5.5: $4 input, $0.20 cache read, $5 cache write, $20 output.
    expect(costOf('claude-opus-5-5', totals)).toBeCloseTo(29.2, 6);
    expect(costOf('unknown-model', totals)).toBeNull();
  });
});

describe('buildUsageOverview', () => {
  const window = { from: 0, to: 3 * DAY, bucket: 'day' as const, bucketMs: DAY };

  test('totals, ranks and fills every bucket', () => {
    const overview = buildUsageOverview(
      {
        from: 0,
        to: 3 * DAY,
        bucket: 'day',
        providers: ['antigravity', 'claude'],
        sessions: { total: 3, by_provider: { claude: 2, antigravity: 1 } },
        series: [
          row({ t: 0, uncached: 100, output: 50, total: 150 }),
          row({ t: 2 * DAY, cache_read: 1000, total: 1000 }),
          row({
            t: 2 * DAY,
            provider: 'antigravity',
            model: 'unpriced-custom-model',
            uncached: 10,
            total: 10,
          }),
        ],
      },
      window
    );

    expect(overview.totals.total).toBe(1160);
    expect(overview.sessions).toBe(3);
    expect(overview.providers.map((p) => p.provider)).toEqual(['claude', 'antigravity']);
    expect(overview.providers[0].sessions).toBe(2);
    expect(overview.providers[1].hasUnpriced).toBe(true);
    expect(overview.models[1].cost).toBeNull();
    expect(overview.unpricedModels).toEqual(['unpriced-custom-model']);
    expect(overview.series.tokens.map((p) => p.values.claude ?? 0)).toEqual([150, 0, 1000]);
    expect(overview.series.tokens[2].values.antigravity).toBe(10);
    expect(overview.cacheSavings).toBeCloseTo((1000 * (4 - 0.2)) / 1_000_000, 10);
  });

  test('places a bucket shifted by a DST hour in the right slot', () => {
    const overview = buildUsageOverview(
      {
        from: 0,
        to: 3 * DAY,
        bucket: 'day',
        providers: ['claude'],
        sessions: { total: 0, by_provider: {} },
        series: [row({ t: DAY + HOUR, total: 5 })],
      },
      window
    );
    expect(overview.series.tokens.map((p) => p.values.claude ?? 0)).toEqual([0, 5, 0]);
  });
});

describe('normalizeUsageSummary', () => {
  test('drops malformed rows and fields', () => {
    const summary = normalizeUsageSummary({
      bucket: 'day',
      series: [{ t: 5, provider: '', model: 'm', total: -3, output: 'x' }, null, 'bad'],
      sessions: { total: 2, by_provider: { claude: 2, bad: 'x' } },
      providers: ['claude', 7, ''],
    });
    expect(summary.series).toHaveLength(1);
    expect(summary.series[0]).toMatchObject({ provider: 'unknown', total: 0, output: 0 });
    expect(summary.sessions.by_provider).toEqual({ claude: 2, bad: 0 });
    expect(summary.providers).toEqual(['claude']);
  });

  test('rejects a body without a series', () => {
    expect(() => normalizeUsageSummary({ error: 'nope' })).toThrow();
  });
});

describe('formatting', () => {
  test('formats money and shares', () => {
    expect(formatUsd(4750.317)).toBe('$4,750.32');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatShare(1, 2000)).toBe('<0.1%');
    expect(formatShare(942, 1000)).toBe('94.2%');
  });
});
