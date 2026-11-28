import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ProviderArtwork } from '@/components/common/ProviderArtwork';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/features/authFiles/constants';
import { useNow } from '@/hooks/useNow';
import type { ResolvedTheme } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';
import type { QuotaFileEntry } from '../logic';
import type { QuotaCardState } from '../providers';
import type { QuotaProviderType } from '../providers/types';
import { buildTimelineLane } from '../quotaTimelineModel';
import {
  appendPoolHistory,
  buildPoolProjection,
  POOL_MAX_PERIOD_HOURS,
  poolSpan,
  readPoolHistory,
  sampleSeriesAt,
  SESSION_NAV_STEP_MS,
  SESSION_WINDOW_HOURS,
  writePoolHistory,
  type BurnWindowHours,
  type FutureUsagePreset,
  type PoolAccount,
  type PoolHistoryStore,
  type PoolProjection,
  type PoolViewMode,
  type PoolWindowMode,
} from '../quotaPoolModel';
import styles from './QuotaPoolPanel.module.scss';

const PROVIDER_ACCENT: Record<QuotaProviderType, string> = {
  claude: '#e07a5f',
  codex: '#60a5fa',
  xai: '#a78bfa',
  antigravity: '#38bdf8',
  kimi: '#34d399',
  devin: '#818cf8',
  meta: '#3b82f6',
  copilot: '#a1a1aa',
  plugin: '#a1a1aa',
};

const PROVIDER_ORDER: QuotaProviderType[] = [
  'claude',
  'codex',
  'xai',
  'antigravity',
  'kimi',
  'devin',
  'meta',
  'copilot',
  'plugin',
];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatShortDate(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function formatAxisDay(ms: number): string {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}`;
}

function formatDayTime(ms: number): string {
  const d = new Date(ms);
  const hour24 = d.getHours();
  const suffix = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 || 12;
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${WEEKDAYS[d.getDay()]} ${hour12}:${mins} ${suffix}`;
}

function formatAxisHour(ms: number): string {
  const d = new Date(ms);
  const hour24 = d.getHours();
  if (hour24 === 0) return `${WEEKDAYS[d.getDay()]} ${d.getDate()}`;
  const suffix = hour24 >= 12 ? 'PM' : 'AM';
  return `${hour24 % 12 || 12} ${suffix}`;
}

const WINDOW_MODES: readonly PoolWindowMode[] = ['weekly', 'session'];
const WINDOW_MODE_LABEL: Record<PoolWindowMode, string> = {
  weekly: 'Weekly',
  session: `${SESSION_WINDOW_HOURS}h`,
};

type PoolAccountsByProvider = Map<QuotaProviderType, PoolAccount[]>;

function readHistories(): Record<PoolWindowMode, PoolHistoryStore> {
  return { weekly: readPoolHistory('weekly'), session: readPoolHistory('session') };
}

function formatDurationShort(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${mins}m`;
}

export interface QuotaPoolPanelProps {
  entries: QuotaFileEntry[];
  quotaFor: (entry: QuotaFileEntry) => QuotaCardState | undefined;
  resolvedTheme: ResolvedTheme;
  showAccounts: boolean;
  onToggleAccounts: () => void;
}

export function QuotaPoolPanel({
  entries,
  quotaFor,
  resolvedTheme,
  showAccounts,
  onToggleAccounts,
}: QuotaPoolPanelProps) {
  const { t } = useTranslation();
  const now = useNow(true);

  const [viewMode, setViewMode] = useState<PoolViewMode>('remaining');
  const [windowMode, setWindowMode] = useState<PoolWindowMode>('weekly');
  const [burnWindow, setBurnWindow] = useState<BurnWindowHours>(3);
  const [futurePreset, setFuturePreset] = useState<FutureUsagePreset>('same');
  // Weekly: whole days. Session: milliseconds. Reset whenever the window mode changes.
  const [offset, setOffset] = useState(0);
  const [histories, setHistories] = useState(readHistories);

  const span = useMemo(() => poolSpan(offset, now, windowMode), [offset, now, windowMode]);
  const navStep = windowMode === 'weekly' ? 7 : SESSION_NAV_STEP_MS;

  // Group loaded accounts with numeric remaining quota by provider, once per window mode.
  // Both are always built so each mode keeps recording history while the other is shown.
  const accountsByMode = useMemo(() => {
    const out: Record<PoolWindowMode, PoolAccountsByProvider> = {
      weekly: new Map(),
      session: new Map(),
    };
    for (const entry of entries) {
      if (entry.file.disabled) continue;
      const quota = quotaFor(entry);
      if (!quota || quota.status !== 'success') continue;
      for (const mode of WINDOW_MODES) {
        const lane = buildTimelineLane({
          name: getQuotaCacheKey(entry.file),
          displayName: entry.file.name,
          provider: entry.type,
          quota,
          maxPeriodHours: POOL_MAX_PERIOD_HOURS[mode],
        });
        if (lane.remaining === null) continue;
        // Lanes fall back to a longer window when no 5h one exists; keep those out of the 5h pool.
        if (mode === 'session' && lane.periodHours !== SESSION_WINDOW_HOURS) continue;
        const map = out[mode];
        const list = map.get(entry.type) ?? [];
        list.push({
          id: lane.name,
          name: lane.displayName,
          provider: entry.type,
          remaining: lane.remaining,
          anchorMs: lane.anchorMs,
          periodHours: lane.periodHours,
        });
        map.set(entry.type, list);
      }
    }
    return out;
  }, [entries, quotaFor]);

  // Record fresh quota snapshots to localStorage whenever loaded totals change.
  const lastRecordedSigRef = useRef('');
  useEffect(() => {
    const sig = WINDOW_MODES.map((mode) =>
      [...accountsByMode[mode].entries()]
        .map(
          ([provider, list]) =>
            `${mode}:${provider}:${list.length}:${Math.round(list.reduce((s, a) => s + a.remaining, 0))}`
        )
        .sort()
        .join('|')
    ).join('||');
    if (sig === '||' || sig === lastRecordedSigRef.current) return;
    lastRecordedSigRef.current = sig;

    setHistories((prev) => {
      let next = prev;
      const recordedAt = Date.now();
      for (const mode of WINDOW_MODES) {
        let store = prev[mode];
        for (const [provider, list] of accountsByMode[mode].entries()) {
          const total = list.reduce((sum, item) => sum + item.remaining, 0);
          store = appendPoolHistory(store, provider, total, list.length * 100, recordedAt);
        }
        if (store !== prev[mode]) {
          writePoolHistory(store, mode);
          next = { ...next, [mode]: store };
        }
      }
      return next;
    });
  }, [accountsByMode]);

  const projections = useMemo(() => {
    const out: PoolProjection[] = [];
    const accountsByProvider = accountsByMode[windowMode];
    const history = histories[windowMode];
    for (const provider of PROVIDER_ORDER) {
      const accounts = accountsByProvider.get(provider);
      if (!accounts || accounts.length === 0) continue;
      out.push(
        buildPoolProjection(provider, accounts, history[provider] ?? [], {
          burnWindowHours: burnWindow,
          futurePreset,
          now,
          spanStartMs: span.startMs,
          spanEndMs: span.endMs,
          resetClusterMs: windowMode === 'session' ? 30 * 60_000 : 2 * HOUR_MS,
        })
      );
    }
    return out;
  }, [
    accountsByMode,
    windowMode,
    histories,
    burnWindow,
    futurePreset,
    now,
    span.startMs,
    span.endMs,
  ]);

  const hasAnyAccounts = accountsByMode.weekly.size > 0 || accountsByMode.session.size > 0;

  if (!hasAnyAccounts) return null;

  return (
    <section className={styles.wrapper} aria-label="Pooled quota projection">
      <div className={styles.controlsBar}>
        <div className={styles.controlsLeft}>
          <div className={styles.segment} role="group" aria-label="Quota window">
            {WINDOW_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className={`${styles.segBtn} ${windowMode === mode ? styles.segBtnActive : ''}`}
                aria-pressed={windowMode === mode}
                onClick={() => {
                  setWindowMode(mode);
                  setOffset(0);
                }}
              >
                {WINDOW_MODE_LABEL[mode]}
              </button>
            ))}
          </div>

          <div className={styles.segment} role="group" aria-label="Chart metric">
            <button
              type="button"
              className={`${styles.segBtn} ${viewMode === 'remaining' ? styles.segBtnActive : ''}`}
              aria-pressed={viewMode === 'remaining'}
              onClick={() => setViewMode('remaining')}
            >
              Remaining
            </button>
            <button
              type="button"
              className={`${styles.segBtn} ${viewMode === 'drain' ? styles.segBtnActive : ''}`}
              aria-pressed={viewMode === 'drain'}
              onClick={() => setViewMode('drain')}
            >
              Drain rate
            </button>
          </div>

          <div className={styles.controlGroup}>
            <span className={styles.controlLabel}>Burn rate</span>
            <div className={styles.segment} role="group" aria-label="Burn rate window">
              {([1, 3, 6] as const).map((hours) => (
                <button
                  key={hours}
                  type="button"
                  className={`${styles.segBtn} ${burnWindow === hours ? styles.segBtnActive : ''}`}
                  aria-pressed={burnWindow === hours}
                  onClick={() => setBurnWindow(hours)}
                >
                  {hours}h
                </button>
              ))}
            </div>
          </div>

          <div className={styles.controlGroup}>
            <label className={styles.controlLabel} htmlFor="pool-future-usage">
              Future usage
            </label>
            <select
              id="pool-future-usage"
              className={styles.nativeSelect}
              value={futurePreset}
              onChange={(event) => setFuturePreset(event.target.value as FutureUsagePreset)}
            >
              <option value="same">Same as now</option>
              <option value="half">Half (0.5×)</option>
              <option value="double">Heavy (2×)</option>
              <option value="none">Idle (0×)</option>
            </select>
          </div>

          <button
            type="button"
            className={`${styles.accountsToggle} ${showAccounts ? styles.accountsToggleActive : ''}`}
            aria-pressed={showAccounts}
            onClick={onToggleAccounts}
          >
            Accounts
          </button>
        </div>

        <div className={styles.controlsRight}>
          <span className={styles.dateRangeText}>
            {windowMode === 'session'
              ? `${formatDayTime(span.startMs)} to ${formatDayTime(span.endMs)}`
              : `${formatShortDate(span.startMs)} to ${formatShortDate(span.endMs - DAY_MS)}`}
          </span>
          <div className={styles.dateNav}>
            <button
              type="button"
              className={styles.navBtn}
              aria-label={windowMode === 'session' ? 'Previous 12 hours' : 'Previous week'}
              onClick={() => setOffset((v) => v - navStep)}
            >
              ‹
            </button>
            <button
              type="button"
              className={styles.navBtn}
              disabled={offset === 0}
              onClick={() => setOffset(0)}
            >
              {windowMode === 'session' ? 'Now' : 'Today'}
            </button>
            <button
              type="button"
              className={styles.navBtn}
              aria-label={windowMode === 'session' ? 'Next 12 hours' : 'Next week'}
              onClick={() => setOffset((v) => v + navStep)}
            >
              ›
            </button>
          </div>
        </div>
      </div>

      <div className={styles.cards}>
        {projections.length === 0 && windowMode === 'session' && (
          <p className={styles.emptyNote}>
            No credentials report a {SESSION_WINDOW_HOURS}-hour window.
          </p>
        )}
        {projections.map((projection) => (
          <PoolProviderCard
            key={projection.provider}
            projection={projection}
            span={span}
            now={now}
            windowMode={windowMode}
            viewMode={viewMode}
            burnWindow={burnWindow}
            resolvedTheme={resolvedTheme}
            label={getTypeLabel(t, projection.provider)}
          />
        ))}
      </div>
    </section>
  );
}

interface PoolProviderCardProps {
  projection: PoolProjection;
  span: { startMs: number; endMs: number };
  now: number;
  windowMode: PoolWindowMode;
  viewMode: PoolViewMode;
  burnWindow: BurnWindowHours;
  resolvedTheme: ResolvedTheme;
  label: string;
}

const CHART_H = 224;
const PAD_L = 48;
const PAD_R = 16;
const PAD_T = 30;
const PAD_B = 28;
const PLOT_H = CHART_H - PAD_T - PAD_B;

function PoolProviderCard({
  projection,
  span,
  now,
  windowMode,
  viewMode,
  burnWindow,
  resolvedTheme,
  label,
}: PoolProviderCardProps) {
  const chartWrapRef = useRef<HTMLDivElement>(null);
  const [chartW, setChartW] = useState(960);
  const [hoverX, setHoverX] = useState<number | null>(null);

  useEffect(() => {
    const el = chartWrapRef.current;
    if (!el) return;
    const update = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 100) setChartW(next);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const plotW = Math.max(100, chartW - PAD_L - PAD_R);
  const accent = PROVIDER_ACCENT[projection.provider] ?? '#a1a1aa';
  const iconSrc = getAuthFileIcon(projection.provider, resolvedTheme);
  const gradId = `pool-grad-${projection.provider}`;

  const spanMs = Math.max(1, span.endMs - span.startMs);
  const xOf = (t: number) => PAD_L + ((t - span.startMs) / spanMs) * plotW;

  const yMax =
    viewMode === 'remaining'
      ? Math.max(100, projection.maxCapacity)
      : Math.max(
          5,
          Math.ceil(
            Math.max(
              projection.effectiveBurnPerHour * 1.4,
              ...projection.recordedDrainPoints.map((p) => p.value * 1.2)
            ) / 5
          ) * 5
        );

  const yOf = (val: number) => PAD_T + (1 - Math.min(yMax, Math.max(0, val)) / yMax) * PLOT_H;

  const recorded =
    viewMode === 'remaining' ? projection.recordedPoints : projection.recordedDrainPoints;
  const projected = useMemo(
    () =>
      viewMode === 'remaining'
        ? projection.projectedPoints
        : [
            { t: now, value: projection.effectiveBurnPerHour },
            { t: span.endMs, value: projection.effectiveBurnPerHour },
          ],
    [viewMode, projection.projectedPoints, projection.effectiveBurnPerHour, now, span.endMs]
  );

  const toLinePath = (pts: readonly { t: number; value: number }[]) =>
    pts
      .filter((p) => p.t >= span.startMs && p.t <= span.endMs)
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'}${xOf(p.t).toFixed(1)},${yOf(p.value).toFixed(1)}`)
      .join(' ');

  const toAreaPath = (pts: readonly { t: number; value: number }[]) => {
    const visible = pts.filter((p) => p.t >= span.startMs && p.t <= span.endMs);
    if (visible.length < 2) return '';
    const line = toLinePath(visible);
    const firstX = xOf(visible[0].t).toFixed(1);
    const lastX = xOf(visible[visible.length - 1].t).toFixed(1);
    const baseY = (PAD_T + PLOT_H).toFixed(1);
    return `${line} L${lastX},${baseY} L${firstX},${baseY} Z`;
  };

  const recordedLine = toLinePath(recorded);
  const recordedArea = toAreaPath(recorded);
  const projectedLine = toLinePath(projected);
  const projectedArea = toAreaPath(projected);

  // X axis ticks: days in the weekly view, every 3 hours in the 5h view
  // (skip alternate ticks on narrow viewports so labels never crowd).
  const dayTicks = useMemo(() => {
    const ticks: number[] = [];
    const cursor = new Date(span.startMs);
    if (windowMode === 'session') {
      cursor.setMinutes(0, 0, 0);
      while (cursor.getHours() % 3 !== 0) cursor.setHours(cursor.getHours() + 1);
      while (cursor.getTime() < span.endMs) {
        ticks.push(cursor.getTime());
        cursor.setHours(cursor.getHours() + 3);
      }
      return ticks;
    }
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() < span.endMs) {
      ticks.push(cursor.getTime());
      cursor.setDate(cursor.getDate() + 1);
    }
    return ticks;
  }, [span.startMs, span.endMs, windowMode]);

  const dayLabelStep = plotW < 640 ? 2 : 1;
  const formatTick = windowMode === 'session' ? formatAxisHour : formatAxisDay;

  // De-overlap reset annotations horizontally and place cleanly above the reset peak.
  const visibleResetLabels = useMemo(() => {
    if (viewMode !== 'remaining') return [];
    const placed: { x: number; y: number; text: string }[] = [];
    for (const marker of projection.resetMarkers) {
      if (marker.t < span.startMs || marker.t > span.endMs) continue;
      const x = PAD_L + ((marker.t - span.startMs) / spanMs) * plotW;
      const peakY = PAD_T + (1 - Math.min(yMax, Math.max(0, marker.valueAfter)) / yMax) * PLOT_H;
      const y = Math.max(14, peakY - 9);
      if (placed.some((p) => Math.abs(p.x - x) < 52)) continue;
      placed.push({ x, y, text: `+${marker.delta}%` });
    }
    return placed;
  }, [viewMode, projection.resetMarkers, span.startMs, span.endMs, spanMs, plotW, yMax]);

  const nowInSpan = now >= span.startMs && now <= span.endMs;
  const nowX = xOf(now);

  // Hover readout.
  const hoverData = useMemo(() => {
    if (hoverX === null) return null;
    const clampedX = Math.min(PAD_L + plotW, Math.max(PAD_L, hoverX));
    const t = span.startMs + ((clampedX - PAD_L) / plotW) * spanMs;
    const isProjected = t >= now;
    const val = isProjected ? sampleSeriesAt(projected, t) : sampleSeriesAt(recorded, t);
    if (val === null) return null;
    return {
      x: clampedX,
      y: PAD_T + (1 - Math.min(yMax, Math.max(0, val)) / yMax) * PLOT_H,
      t,
      val,
      isProjected,
    };
  }, [hoverX, span.startMs, spanMs, plotW, now, projected, recorded, yMax]);

  const poolEmptyText =
    projection.poolEmptyAtMs !== null
      ? formatDayTime(projection.poolEmptyAtMs)
      : projection.effectiveBurnPerHour <= 0.01
        ? 'No burn'
        : windowMode === 'session'
          ? `Not by ${formatDayTime(span.endMs)}`
          : `Not by ${formatShortDate(span.endMs - DAY_MS)}`;

  const firstEmptyText =
    projection.firstEmptyAtMs !== null && projection.firstEmptyAtMs > now
      ? formatDurationShort(projection.firstEmptyAtMs - now)
      : projection.firstEmptyAtMs !== null
        ? 'Now'
        : '—';

  const nextResetText = projection.nextReset
    ? `+${projection.nextReset.delta}% ${formatDayTime(projection.nextReset.t)}`
    : '—';

  const burnLabel = projection.burn.estimated ? 'Est. burn' : `Burn, last ${burnWindow}h`;

  return (
    <article className={styles.poolCard}>
      <div className={styles.cardHeader}>
        <div className={styles.heroBlock}>
          <div className={styles.providerRow}>
            <span
              className={styles.providerIconWrap}
              style={
                isThemeSurfaceIconProvider(projection.provider)
                  ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
                  : undefined
              }
            >
              <ProviderArtwork
                provider={projection.provider}
                src={iconSrc}
                className={styles.providerIcon}
              >
                <span>{label.slice(0, 1).toUpperCase()}</span>
              </ProviderArtwork>
            </span>
            <span>{label}</span>
            <span className={styles.accountCount}>
              {projection.accounts.length}{' '}
              {projection.accounts.length === 1 ? 'account' : 'accounts'}
            </span>
          </div>
          <div className={styles.heroNumberRow}>
            <span className={styles.heroPercent}>{Math.round(projection.currentRemaining)}%</span>
            <span className={styles.heroSub}>of {projection.maxCapacity}%</span>
          </div>
        </div>

        <div className={styles.statsGrid}>
          <div className={styles.statItem}>
            <span className={styles.statLabel}>Pool empty</span>
            <span className={styles.statValue}>{poolEmptyText}</span>
          </div>
          <div className={styles.statItem}>
            <span className={styles.statLabel}>First empty</span>
            <span className={`${styles.statValue} ${styles.statValueMuted}`}>{firstEmptyText}</span>
          </div>
          <div className={styles.statItem}>
            <span className={styles.statLabel}>Next reset</span>
            <span className={styles.statValue}>{nextResetText}</span>
          </div>
          <div className={styles.statItem}>
            <span className={styles.statLabel}>{burnLabel}</span>
            <span className={styles.statValue}>
              {projection.effectiveBurnPerHour.toFixed(1)}%/h
            </span>
          </div>
        </div>
      </div>

      <div className={styles.chartWrap} ref={chartWrapRef}>
        {hoverData && (
          <div className={styles.tooltip}>
            {formatDayTime(hoverData.t)} ·{' '}
            {viewMode === 'remaining'
              ? `${Math.round(hoverData.val)}% left`
              : `${hoverData.val.toFixed(1)}%/h`}{' '}
            · {hoverData.isProjected ? 'Projected' : 'Recorded'}
          </div>
        )}

        <svg
          className={styles.svg}
          width={chartW}
          height={CHART_H}
          viewBox={`0 0 ${chartW} ${CHART_H}`}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (rect.width <= 0) return;
            setHoverX(event.clientX - rect.left);
          }}
          onMouseLeave={() => setHoverX(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={accent} stopOpacity="0.22" />
              <stop offset="100%" stopColor={accent} stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Horizontal gridlines: 0%, 50%, 100% */}
          {[0, 0.5, 1].map((frac) => {
            const val = Math.round(yMax * frac);
            const y = yOf(val);
            return (
              <g key={frac}>
                <line x1={PAD_L} x2={chartW - PAD_R} y1={y} y2={y} className={styles.gridLine} />
                <text x={PAD_L - 10} y={y + 3.5} textAnchor="end" className={styles.axisTickText}>
                  {viewMode === 'remaining' ? `${val}%` : `${val}/h`}
                </text>
              </g>
            );
          })}

          {/* X-axis day ticks */}
          {dayTicks.map((dayMs, index) => {
            const x = xOf(dayMs);
            if (x < PAD_L - 2 || x > chartW - PAD_R + 2) return null;
            const showLabel = index % dayLabelStep === 0 && x < chartW - PAD_R - 22;
            return (
              <g key={dayMs}>
                {showLabel && (
                  <text x={x} y={CHART_H - 7} textAnchor="middle" className={styles.axisTickText}>
                    {formatTick(dayMs)}
                  </text>
                )}
              </g>
            );
          })}

          {/* Area fills */}
          {recordedArea && <path d={recordedArea} fill={`url(#${gradId})`} />}
          {projectedArea && <path d={projectedArea} fill={`url(#${gradId})`} opacity="0.65" />}

          {/* Recorded solid line */}
          {recordedLine && (
            <path
              d={recordedLine}
              fill="none"
              stroke={accent}
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
          )}

          {/* Projected dashed line */}
          {projectedLine && (
            <path
              d={projectedLine}
              fill="none"
              stroke={accent}
              strokeWidth="1.6"
              strokeDasharray="4 4"
              strokeLinejoin="round"
            />
          )}

          {/* Current moment marker */}
          {nowInSpan && (
            <g>
              <line
                x1={nowX}
                x2={nowX}
                y1={PAD_T - 4}
                y2={PAD_T + PLOT_H}
                className={styles.nowLine}
              />
              <text x={nowX} y={PAD_T - 12} textAnchor="middle" className={styles.nowLabel}>
                Now
              </text>
              <circle
                cx={nowX}
                cy={yOf(
                  viewMode === 'remaining'
                    ? projection.currentRemaining
                    : projection.effectiveBurnPerHour
                )}
                r="3.2"
                fill={accent}
              />
            </g>
          )}

          {/* Reset jump annotations */}
          {visibleResetLabels.map((item) => (
            <text
              key={`${item.x}-${item.text}`}
              x={item.x}
              y={item.y}
              textAnchor="middle"
              className={styles.resetLabel}
            >
              {item.text}
            </text>
          ))}

          {/* Pool empty callout */}
          {viewMode === 'remaining' &&
            projection.poolEmptyAtMs !== null &&
            projection.poolEmptyAtMs >= span.startMs &&
            projection.poolEmptyAtMs <= span.endMs &&
            (() => {
              const ex = xOf(projection.poolEmptyAtMs);
              const alignEnd = ex > chartW - PAD_R - 130;
              return (
                <g>
                  <circle cx={ex} cy={yOf(0)} r="3.5" fill="#ef4444" />
                  <text
                    x={alignEnd ? ex - 8 : ex + 8}
                    y={yOf(0) - 9}
                    textAnchor={alignEnd ? 'end' : 'start'}
                    className={styles.emptyCallout}
                  >
                    Empty {formatDayTime(projection.poolEmptyAtMs)}
                  </text>
                </g>
              );
            })()}

          {/* Interactive hover marker */}
          {hoverData && (
            <g>
              <line
                x1={hoverData.x}
                x2={hoverData.x}
                y1={PAD_T}
                y2={PAD_T + PLOT_H}
                className={styles.hoverLine}
              />
              <circle
                cx={hoverData.x}
                cy={hoverData.y}
                r="4"
                fill={accent}
                stroke="var(--bg-primary)"
                strokeWidth="1.5"
              />
            </g>
          )}
        </svg>
      </div>

      <div className={styles.legend}>
        <span>Pool</span>
        <span className={styles.legendItem}>
          <span className={styles.legendSolid} style={{ background: accent }} />
          Recorded
        </span>
        <span className={styles.legendItem}>
          <span className={styles.legendDashed} style={{ borderColor: accent }} />
          Projected
        </span>
      </div>
    </article>
  );
}
