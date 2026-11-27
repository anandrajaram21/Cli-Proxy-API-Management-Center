import { describe, expect, test } from 'bun:test';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';
import {
  appendPoolHistory,
  buildPoolProjection,
  computeBurnRate,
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
});
