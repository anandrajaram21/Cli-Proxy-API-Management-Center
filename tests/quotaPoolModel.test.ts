import { describe, expect, test } from 'bun:test';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';
import {
  appendPoolHistory,
  buildPoolProjection,
  computeBurnRate,
  poolSpan,
  sampleSeriesAt,
  type PoolAccount,
} from '@/features/quota/quotaPoolModel';

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

describe('quotaPoolModel', () => {
  test('computeBurnRate measures downward deltas and ignores reset jumps', () => {
    const accounts: PoolAccount[] = [
      { id: 'a', name: 'a', provider: 'claude', remaining: 140, anchorMs: null, periodHours: null },
    ];
    const history = [
      { t: NOW - 3 * HOUR_MS, remaining: 180, capacity: 200 },
      { t: NOW - 2 * HOUR_MS, remaining: 170, capacity: 200 }, // -10 in 1h
      { t: NOW - 1 * HOUR_MS, remaining: 200, capacity: 200 }, // reset jump (+30, skipped)
      { t: NOW, remaining: 190, capacity: 200 }, // -10 in 1h
    ];

    const burn = computeBurnRate(accounts, history, 3, NOW);
    expect(burn.estimated).toBe(false);
    expect(burn.ratePerHour).toBeCloseTo(10, 4);
  });

  test('computeBurnRate falls back to window-implied estimate on first load', () => {
    const accounts: PoolAccount[] = [
      {
        id: 'a',
        name: 'a',
        provider: 'claude',
        remaining: 76, // 24% used over 12h elapsed => 2%/h
        anchorMs: NOW + (168 - 12) * HOUR_MS,
        periodHours: 168,
      },
    ];

    const burn = computeBurnRate(accounts, [], 3, NOW);
    expect(burn.estimated).toBe(true);
    expect(burn.ratePerHour).toBeCloseTo(2, 3);
  });

  test('buildPoolProjection models sawtooth resets and pool exhaustion', () => {
    const accounts: PoolAccount[] = [
      {
        id: 'a',
        name: 'a',
        provider: 'codex',
        remaining: 50,
        anchorMs: NOW + 48 * HOUR_MS,
        periodHours: 168,
      },
      {
        id: 'b',
        name: 'b',
        provider: 'codex',
        remaining: 50,
        anchorMs: NOW + 72 * HOUR_MS,
        periodHours: 168,
      },
    ];

    // 10%/h total drain -> 100% pool empties in 10h, then resets at +48h (+100%) and +72h (+100%).
    const history = [
      { t: NOW - 2 * HOUR_MS, remaining: 120, capacity: 200 },
      { t: NOW, remaining: 100, capacity: 200 },
    ];

    const proj = buildPoolProjection('codex', accounts, history, {
      burnWindowHours: 3,
      futurePreset: 'same',
      now: NOW,
      spanStartMs: NOW - 2 * DAY_MS,
      spanEndMs: NOW + 5 * DAY_MS,
    });

    expect(proj.maxCapacity).toBe(200);
    expect(proj.currentRemaining).toBe(100);
    expect(proj.poolEmptyAtMs).toBeCloseTo(NOW + 10 * HOUR_MS, -3);
    expect(proj.firstEmptyAtMs).toBeCloseTo(NOW + 10 * HOUR_MS, -3);
    expect(proj.resetMarkers.length).toBeGreaterThanOrEqual(2);
    expect(proj.resetMarkers[0].delta).toBe(100);
    expect(proj.nextReset?.t).toBe(NOW + 48 * HOUR_MS);
  });

  test('appendPoolHistory deduplicates rapid unchanged points and prunes old entries', () => {
    const initial = {
      claude: [{ t: NOW - 20 * DAY_MS, remaining: 50, capacity: 100 }],
    };
    const afterFirst = appendPoolHistory(initial, 'claude', 80, 100, NOW);
    expect(afterFirst.claude).toHaveLength(1);
    expect(afterFirst.claude?.[0].remaining).toBe(80);

    const afterDuplicate = appendPoolHistory(afterFirst, 'claude', 80.2, 100, NOW + 60_000);
    expect(afterDuplicate).toBe(afterFirst);

    const afterDrop = appendPoolHistory(afterFirst, 'claude', 75, 100, NOW + 60_000);
    expect(afterDrop.claude).toHaveLength(2);
  });

  test('sampleSeriesAt interpolates linearly between points', () => {
    const pts = [
      { t: 0, value: 100 },
      { t: 10, value: 50 },
    ];
    expect(sampleSeriesAt(pts, 5)).toBe(75);
    expect(sampleSeriesAt(pts, -1)).toBeNull();
  });

  test('poolSpan session mode covers 12h back to 24h ahead on the hour and shifts by offset', () => {
    const now = new Date(2026, 10, 27, 14, 37, 12).getTime();
    const hourStart = new Date(2026, 10, 27, 14, 0, 0).getTime();

    const span = poolSpan(0, now, 'session');
    expect(span.startMs).toBe(hourStart - 12 * HOUR_MS);
    expect(span.endMs - span.startMs).toBe(36 * HOUR_MS);

    const earlier = poolSpan(-12 * HOUR_MS, now, 'session');
    expect(earlier.startMs).toBe(span.startMs - 12 * HOUR_MS);
  });

  test('poolSpan defaults to the 14-day weekly span', () => {
    const now = new Date(2026, 10, 27, 14, 37, 12).getTime();
    const span = poolSpan(0, now);
    expect(span.startMs).toBe(new Date(2026, 10, 24, 0, 0, 0).getTime());
    expect(span).toEqual(poolSpan(0, now, 'weekly'));
  });

  test('buildPoolProjection repeats 5h session resets and clusters them by resetClusterMs', () => {
    const accounts: PoolAccount[] = [
      {
        id: 'a',
        name: 'a',
        provider: 'claude',
        remaining: 40,
        anchorMs: NOW + 1 * HOUR_MS,
        periodHours: 5,
      },
      {
        id: 'b',
        name: 'b',
        provider: 'claude',
        remaining: 80,
        anchorMs: NOW + 2 * HOUR_MS,
        periodHours: 5,
      },
    ];

    const options = {
      burnWindowHours: 3 as const,
      futurePreset: 'none' as const,
      now: NOW,
      spanStartMs: NOW - 12 * HOUR_MS,
      spanEndMs: NOW + 24 * HOUR_MS,
    };

    const separate = buildPoolProjection('claude', accounts, [], {
      ...options,
      resetClusterMs: 30 * 60_000,
    });
    expect(separate.nextReset).toEqual({ t: NOW + 1 * HOUR_MS, delta: 60 });
    // Account a resets at +1h only (idle afterwards), b at +2h only.
    expect(separate.resetMarkers.map((m) => m.t)).toEqual([NOW + 1 * HOUR_MS, NOW + 2 * HOUR_MS]);

    const merged = buildPoolProjection('claude', accounts, [], options);
    expect(merged.resetMarkers).toHaveLength(1);
    expect(merged.resetMarkers[0].delta).toBe(80);
  });
});
