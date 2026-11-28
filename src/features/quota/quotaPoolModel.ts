/**
 * Pooled quota history, burn-rate estimation, and sawtooth reset projection.
 *
 * Pure functions (`now` always passed in) so every calculation is directly
 * testable and deterministic. LocalStorage persistence is isolated behind
 * thin read/write helpers.
 */

import { DAY_MS, HOUR_MS } from '@/utils/time/durations';
import type { QuotaProviderType } from './providers/types';

export type PoolViewMode = 'remaining' | 'drain';
/** Which quota window the pool aggregates: the weekly window or the 5-hour session window. */
export type PoolWindowMode = 'weekly' | 'session';
export type BurnWindowHours = 1 | 3 | 6;
export type FutureUsagePreset = 'same' | 'half' | 'double' | 'none';

export const FUTURE_USAGE_MULTIPLIER: Record<FutureUsagePreset, number> = {
  same: 1,
  half: 0.5,
  double: 2,
  none: 0,
};

export interface PoolAccount {
  id: string;
  name: string;
  provider: QuotaProviderType;
  /** Remaining percent in 0..100 for this account's primary quota window. */
  remaining: number;
  /** Known reset instant (epoch ms), if reported. */
  anchorMs: number | null;
  /** Window duration in hours (e.g. 168 for weekly, 5 for session), if reported. */
  periodHours: number | null;
}

export interface PoolHistoryPoint {
  t: number;
  remaining: number;
  capacity: number;
}

export type PoolHistoryStore = Partial<Record<QuotaProviderType, PoolHistoryPoint[]>>;

export interface SeriesPoint {
  t: number;
  value: number;
}

export interface ResetMarker {
  t: number;
  delta: number;
  valueAfter: number;
}

export interface BurnRateResult {
  /** Total pool burn rate in percentage points per hour. */
  ratePerHour: number;
  /** True when derived from current window usage rather than multi-point history. */
  estimated: boolean;
}

export interface PoolProjection {
  provider: QuotaProviderType;
  accounts: PoolAccount[];
  currentRemaining: number;
  maxCapacity: number;
  burn: BurnRateResult;
  effectiveBurnPerHour: number;
  recordedPoints: SeriesPoint[];
  projectedPoints: SeriesPoint[];
  recordedDrainPoints: SeriesPoint[];
  resetMarkers: ResetMarker[];
  poolEmptyAtMs: number | null;
  firstEmptyAtMs: number | null;
  nextReset: { t: number; delta: number } | null;
}

const HISTORY_STORAGE_KEYS: Record<PoolWindowMode, string> = {
  weekly: 'cpa_quota_pool_history_v1',
  session: 'cpa_quota_pool_session_history_v1',
};

export const SESSION_WINDOW_HOURS = 5;
/** Largest window period each mode aggregates. */
export const POOL_MAX_PERIOD_HOURS: Record<PoolWindowMode, number> = {
  weekly: 14 * 24,
  session: SESSION_WINDOW_HOURS,
};
/** How far one press of the previous/next buttons moves the session span. */
export const SESSION_NAV_STEP_MS = 12 * HOUR_MS;

const SESSION_SPAN_BEFORE_MS = 12 * HOUR_MS;
const SESSION_SPAN_MS = 36 * HOUR_MS;
const HISTORY_RETENTION_MS = 14 * DAY_MS;
const MIN_RECORD_INTERVAL_MS = 5 * 60 * 1000;
const MAX_POINTS_PER_PROVIDER = 500;
const EPS = 1e-4;

/**
 * Visible chart span. Weekly: 14 days starting 3 days back, offset in whole days.
 * Session: 36 hours starting 12 hours back (on the hour), offset in milliseconds.
 */
export function poolSpan(
  offset: number,
  now: number,
  mode: PoolWindowMode = 'weekly'
): { startMs: number; endMs: number } {
  if (mode === 'session') {
    const start = new Date(now);
    start.setMinutes(0, 0, 0);
    const startMs = start.getTime() - SESSION_SPAN_BEFORE_MS + offset;
    return { startMs, endMs: startMs + SESSION_SPAN_MS };
  }
  const offsetDays = offset;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 3 + offsetDays);
  const startMs = start.getTime();
  const end = new Date(startMs);
  end.setDate(end.getDate() + 14);
  return { startMs, endMs: end.getTime() };
}

export function readPoolHistory(mode: PoolWindowMode = 'weekly'): PoolHistoryStore {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEYS[mode]);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as PoolHistoryStore;
  } catch {
    return {};
  }
}

export function writePoolHistory(store: PoolHistoryStore, mode: PoolWindowMode = 'weekly'): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(HISTORY_STORAGE_KEYS[mode], JSON.stringify(store));
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

export function appendPoolHistory(
  store: PoolHistoryStore,
  provider: QuotaProviderType,
  remaining: number,
  capacity: number,
  now: number
): PoolHistoryStore {
  if (!(capacity > 0) || !Number.isFinite(remaining)) return store;
  const cutoff = now - HISTORY_RETENTION_MS;
  const existing = (store[provider] ?? []).filter(
    (point) =>
      Number.isFinite(point.t) &&
      Number.isFinite(point.remaining) &&
      point.t >= cutoff &&
      point.t <= now + 60_000
  );
  const last = existing[existing.length - 1];
  const roundedRemaining = Math.round(remaining * 10) / 10;

  if (
    last &&
    now - last.t < MIN_RECORD_INTERVAL_MS &&
    Math.abs(last.remaining - roundedRemaining) < 1 &&
    last.capacity === capacity
  ) {
    return store;
  }

  const nextList = [...existing, { t: now, remaining: roundedRemaining, capacity }].slice(
    -MAX_POINTS_PER_PROVIDER
  );

  return {
    ...store,
    [provider]: nextList,
  };
}

/**
 * Compute total pool burn rate (%/hour) over the requested lookback window.
 *
 * Uses recorded snapshots when at least two points span >= 5 minutes; skips
 * upward jumps caused by quota resets. Falls back to window-implied average
 * burn rate so first-time visitors still see a realistic projection.
 */
export function computeBurnRate(
  accounts: readonly PoolAccount[],
  history: readonly PoolHistoryPoint[],
  windowHours: BurnWindowHours,
  now: number
): BurnRateResult {
  const windowStart = now - windowHours * HOUR_MS;
  const recent = history
    .filter((point) => point.t >= windowStart && point.t <= now)
    .sort((a, b) => a.t - b.t);

  if (recent.length >= 2) {
    const spanHours = (recent[recent.length - 1].t - recent[0].t) / HOUR_MS;
    if (spanHours >= 5 / 60) {
      let drained = 0;
      let activeHours = 0;
      for (let i = 1; i < recent.length; i += 1) {
        const dtHours = (recent[i].t - recent[i - 1].t) / HOUR_MS;
        if (dtHours <= 0) continue;
        const delta = recent[i - 1].remaining - recent[i].remaining;
        if (delta >= 0) {
          drained += delta;
          activeHours += dtHours;
        }
      }
      if (activeHours > 0) {
        return { ratePerHour: drained / activeHours, estimated: false };
      }
      return { ratePerHour: 0, estimated: false };
    }
  }

  // Fallback: estimate from current consumption across active windows.
  let estimatedRate = 0;
  for (const account of accounts) {
    const used = Math.max(0, 100 - account.remaining);
    if (
      used <= 0 ||
      account.anchorMs === null ||
      !(account.periodHours && account.periodHours > 0)
    ) {
      continue;
    }
    const periodMs = account.periodHours * HOUR_MS;
    const windowOpen = account.anchorMs - periodMs;
    const elapsedHours = (now - windowOpen) / HOUR_MS;
    if (elapsedHours > 0.25 && elapsedHours <= account.periodHours * 1.05) {
      estimatedRate += used / elapsedHours;
    }
  }

  return { ratePerHour: estimatedRate, estimated: true };
}

function nextResetAfter(anchorMs: number, periodMs: number, afterMs: number): number {
  if (anchorMs > afterMs + EPS) {
    const stepsBack = Math.floor((anchorMs - afterMs) / periodMs);
    let candidate = anchorMs - stepsBack * periodMs;
    while (candidate <= afterMs + EPS) candidate += periodMs;
    return candidate;
  }
  const stepsForward = Math.floor((afterMs - anchorMs) / periodMs) + 1;
  return anchorMs + stepsForward * periodMs;
}

export function buildPoolProjection(
  provider: QuotaProviderType,
  accounts: readonly PoolAccount[],
  history: readonly PoolHistoryPoint[],
  options: {
    burnWindowHours: BurnWindowHours;
    futurePreset: FutureUsagePreset;
    now: number;
    spanStartMs: number;
    spanEndMs: number;
    /** Resets this close together are merged into one marker. Defaults to 2 hours. */
    resetClusterMs?: number;
  }
): PoolProjection {
  const { burnWindowHours, futurePreset, now, spanStartMs, spanEndMs } = options;
  const clusterMs = options.resetClusterMs ?? 2 * HOUR_MS;
  const maxCapacity = accounts.length * 100;
  const currentRemaining = accounts.reduce((sum, item) => sum + item.remaining, 0);
  const burn = computeBurnRate(accounts, history, burnWindowHours, now);
  const effectiveBurnPerHour = Math.max(
    0,
    burn.ratePerHour * FUTURE_USAGE_MULTIPLIER[futurePreset]
  );

  // Recorded history inside visible span up to `now`.
  const recordedPoints: SeriesPoint[] = history
    .filter((point) => point.t >= spanStartMs && point.t < now)
    .sort((a, b) => a.t - b.t)
    .map((point) => ({ t: point.t, value: Math.min(maxCapacity, Math.max(0, point.remaining)) }));

  if (now >= spanStartMs && now <= spanEndMs) {
    recordedPoints.push({ t: now, value: currentRemaining });
  }

  // Recorded drain rate series (hourly %/h between consecutive snapshots).
  const recordedDrainPoints: SeriesPoint[] = [];
  for (let i = 1; i < recordedPoints.length; i += 1) {
    const dtHours = (recordedPoints[i].t - recordedPoints[i - 1].t) / HOUR_MS;
    if (dtHours < 1 / 60) continue;
    const drop = recordedPoints[i - 1].value - recordedPoints[i].value;
    if (drop >= 0) {
      recordedDrainPoints.push({
        t: recordedPoints[i].t,
        value: Math.round((drop / dtHours) * 10) / 10,
      });
    }
  }

  // Event-driven simulation from `now` to `simEndMs`.
  const simEndMs = Math.max(spanEndMs, now);
  interface SimAccount {
    remaining: number;
    anchorMs: number | null;
    periodMs: number | null;
    nextResetMs: number | null;
  }

  const sim: SimAccount[] = accounts.map((account) => {
    const periodMs =
      account.periodHours && account.periodHours > 0 ? account.periodHours * HOUR_MS : null;
    const nextResetMs =
      account.anchorMs !== null && periodMs !== null
        ? nextResetAfter(account.anchorMs, periodMs, now)
        : null;
    return {
      remaining: account.remaining,
      anchorMs: account.anchorMs,
      periodMs,
      nextResetMs,
    };
  });

  const projectedPoints: SeriesPoint[] = [{ t: now, value: currentRemaining }];
  const rawResets: ResetMarker[] = [];
  let poolEmptyAtMs: number | null = currentRemaining <= EPS ? now : null;
  let firstEmptyAtMs: number | null = sim.some((item) => item.remaining <= EPS) ? now : null;
  let nextReset: { t: number; delta: number } | null = null;

  let cursor = now;
  const maxSteps = 500;

  for (let step = 0; step < maxSteps && cursor < simEndMs - EPS; step += 1) {
    // 1. Find earliest reset event across accounts.
    let earliestReset = Infinity;
    for (const item of sim) {
      if (item.nextResetMs !== null && item.nextResetMs < earliestReset) {
        earliestReset = item.nextResetMs;
      }
    }

    // 2. Find earliest account exhaustion time under round-robin proportional burn.
    const active = sim.filter((item) => item.remaining > EPS);
    let earliestEmpty = Infinity;
    if (effectiveBurnPerHour > EPS && active.length > 0) {
      const perAccountRatePerMs = effectiveBurnPerHour / active.length / HOUR_MS;
      for (const item of active) {
        const dt = item.remaining / perAccountRatePerMs;
        const emptyAt = cursor + dt;
        if (emptyAt < earliestEmpty) {
          earliestEmpty = emptyAt;
        }
      }
    }

    const nextEvent = Math.min(simEndMs, earliestReset, earliestEmpty);
    const dtMs = Math.max(0, nextEvent - cursor);

    // Advance drain to `nextEvent`.
    if (dtMs > 0 && effectiveBurnPerHour > EPS && active.length > 0) {
      const drainEach = (effectiveBurnPerHour / active.length) * (dtMs / HOUR_MS);
      for (const item of active) {
        item.remaining = Math.max(0, item.remaining - drainEach);
      }
    }

    cursor = nextEvent;
    const totalBeforeReset = sim.reduce((sum, item) => sum + item.remaining, 0);

    if (firstEmptyAtMs === null && sim.some((item) => item.remaining <= EPS)) {
      firstEmptyAtMs = cursor;
    }
    if (poolEmptyAtMs === null && totalBeforeReset <= EPS) {
      poolEmptyAtMs = cursor;
    }

    projectedPoints.push({ t: cursor, value: totalBeforeReset });

    // Apply any resets happening at `cursor`.
    if (Math.abs(cursor - earliestReset) <= 1000 && cursor <= simEndMs) {
      let added = 0;
      for (const item of sim) {
        if (item.nextResetMs !== null && Math.abs(item.nextResetMs - cursor) <= 1000) {
          added += Math.max(0, 100 - item.remaining);
          item.remaining = 100;
          if (item.periodMs !== null) {
            item.nextResetMs += item.periodMs;
          } else {
            item.nextResetMs = null;
          }
        }
      }
      const totalAfterReset = sim.reduce((sum, item) => sum + item.remaining, 0);
      if (added > 0.5) {
        if (nextReset === null) {
          nextReset = { t: cursor, delta: Math.round(added) };
        }
        rawResets.push({ t: cursor, delta: Math.round(added), valueAfter: totalAfterReset });
        projectedPoints.push({ t: cursor, value: totalAfterReset });
      }
    }
  }

  // Cluster nearby resets so labels stay crisp (+200% instead of overlapping +100%s).
  const resetMarkers: ResetMarker[] = [];
  for (const marker of rawResets) {
    const prev = resetMarkers[resetMarkers.length - 1];
    if (prev && marker.t - prev.t <= clusterMs) {
      prev.delta += marker.delta;
      prev.valueAfter = Math.max(prev.valueAfter, marker.valueAfter);
    } else {
      resetMarkers.push({ ...marker });
    }
  }

  // Also check nextReset even if no quota was used yet (e.g. 100% remaining, burn = 0 -> still show +100% reset schedule).
  if (nextReset === null) {
    let soonest = Infinity;
    let countAtSoonest = 0;
    for (const account of accounts) {
      if (account.anchorMs === null || !(account.periodHours && account.periodHours > 0)) continue;
      const t = nextResetAfter(account.anchorMs, account.periodHours * HOUR_MS, now);
      if (t < soonest - clusterMs) {
        soonest = t;
        countAtSoonest = 1;
      } else if (Math.abs(t - soonest) <= clusterMs) {
        countAtSoonest += 1;
      }
    }
    if (Number.isFinite(soonest)) {
      nextReset = { t: soonest, delta: countAtSoonest * 100 };
    }
  }

  return {
    provider,
    accounts: [...accounts],
    currentRemaining,
    maxCapacity,
    burn,
    effectiveBurnPerHour,
    recordedPoints,
    projectedPoints,
    recordedDrainPoints,
    resetMarkers,
    poolEmptyAtMs,
    firstEmptyAtMs,
    nextReset,
  };
}

/** Linearly interpolate a series value at timestamp `t`. */
export function sampleSeriesAt(points: readonly SeriesPoint[], t: number): number | null {
  if (points.length === 0) return null;
  if (t < points[0].t || t > points[points.length - 1].t) return null;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (t >= a.t && t <= b.t) {
      if (b.t === a.t) return b.value;
      const ratio = (t - a.t) / (b.t - a.t);
      return a.value + (b.value - a.value) * ratio;
    }
  }
  return points[points.length - 1].value;
}
