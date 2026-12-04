import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react';
import { buildSmoothLinePath } from '@/features/dashboard/components/curve';
import { niceCeil } from '@/features/dashboard/utils';
import type { SeriesPoint } from '../usageModel';
import styles from './UsageChart.module.scss';

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
}

interface UsageChartProps {
  points: SeriesPoint[];
  series: ChartSeries[];
  formatValue: (value: number) => string;
  formatTick: (t: number) => string;
  formatTooltipTime: (t: number) => string;
  ariaLabel: string;
}

const HEIGHT = 300;
const PAD = { top: 12, right: 8, bottom: 28, left: 56 };
const TICKS = 4;

/** Overlapping smoothed areas, one per provider, with a hover readout per bucket. */
export function UsageChart({
  points,
  series,
  formatValue,
  formatTick,
  formatTooltipTime,
  ariaLabel,
}: UsageChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const gradientBase = useId().replace(/:/g, '');

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const update = () => setWidth(Math.max(240, Math.round(node.clientWidth)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const plotWidth = width - PAD.left - PAD.right;
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  const baseline = PAD.top + plotHeight;

  const maxValue = useMemo(() => {
    let max = 0;
    for (const point of points) {
      for (const entry of series) max = Math.max(max, point.values[entry.id] ?? 0);
    }
    return niceCeil(max);
  }, [points, series]);

  const xFor = (index: number) =>
    PAD.left + (points.length <= 1 ? plotWidth / 2 : (index / (points.length - 1)) * plotWidth);
  const yFor = (value: number) => PAD.top + plotHeight - (value / maxValue) * plotHeight;

  const paths = series.map((entry) => {
    const coords = points.map((point, index) => ({
      x: xFor(index),
      y: yFor(point.values[entry.id] ?? 0),
    }));
    const line = buildSmoothLinePath(coords, PAD.top, baseline);
    const area =
      coords.length > 0
        ? `${line} L${coords[coords.length - 1].x.toFixed(2)} ${baseline} L${coords[0].x.toFixed(2)} ${baseline} Z`
        : '';
    return { entry, line, area };
  });

  const tickLabels = [0, Math.floor((points.length - 1) / 2), points.length - 1].filter(
    (index, position, all) => index >= 0 && all.indexOf(index) === position
  );

  const handlePointer = (event: PointerEvent<SVGRectElement>) => {
    if (points.length === 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - bounds.left) / bounds.width;
    setHover(Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))));
  };

  const hovered = hover !== null ? points[hover] : null;
  const tooltipLeft = hover !== null ? (xFor(hover) / width) * 100 : 0;

  return (
    <div ref={containerRef} className={styles.chart}>
      <svg
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        role="img"
        aria-label={ariaLabel}
        className={styles.svg}
      >
        <defs>
          {series.map((entry, index) => (
            <linearGradient
              key={entry.id}
              id={`${gradientBase}-${index}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={entry.color} stopOpacity={0.28} />
              <stop offset="100%" stopColor={entry.color} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>

        {Array.from({ length: TICKS + 1 }, (_, step) => {
          const value = (maxValue / TICKS) * step;
          const y = yFor(value);
          return (
            <g key={step}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y} y2={y} className={styles.grid} />
              <text x={PAD.left - 10} y={y} className={styles.axisY}>
                {formatValue(value)}
              </text>
            </g>
          );
        })}

        {paths.map(({ entry, area }, index) =>
          area ? <path key={`a-${entry.id}`} d={area} fill={`url(#${gradientBase}-${index})`} /> : null
        )}
        {paths.map(({ entry, line }) =>
          line ? (
            <path key={`l-${entry.id}`} d={line} stroke={entry.color} className={styles.line} />
          ) : null
        )}

        {tickLabels.map((index, position) => (
          <text
            key={index}
            x={xFor(index)}
            y={HEIGHT - 8}
            className={styles.axisX}
            textAnchor={position === 0 ? 'start' : position === tickLabels.length - 1 ? 'end' : 'middle'}
          >
            {formatTick(points[index].t)}
          </text>
        ))}

        {hover !== null ? (
          <line
            x1={xFor(hover)}
            x2={xFor(hover)}
            y1={PAD.top}
            y2={baseline}
            className={styles.cursor}
          />
        ) : null}

        <rect
          x={PAD.left}
          y={PAD.top}
          width={plotWidth}
          height={plotHeight}
          fill="transparent"
          onPointerMove={handlePointer}
          onPointerDown={handlePointer}
          onPointerLeave={() => setHover(null)}
        />
      </svg>

      {hovered ? (
        <div
          className={styles.tooltip}
          style={{
            left: `${tooltipLeft}%`,
            transform: `translateX(${tooltipLeft > 60 ? '-105%' : '5%'})`,
          }}
          aria-hidden="true"
        >
          <div className={styles.tooltipTime}>{formatTooltipTime(hovered.t)}</div>
          {series.map((entry) => (
            <div key={entry.id} className={styles.tooltipRow}>
              <span className={styles.tooltipDot} style={{ background: entry.color }} />
              <span className={styles.tooltipLabel}>{entry.label}</span>
              <span className={styles.tooltipValue}>
                {formatValue(hovered.values[entry.id] ?? 0)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
