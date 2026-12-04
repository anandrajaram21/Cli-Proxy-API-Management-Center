import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/Select';
import { EmptyState } from '@/components/ui/EmptyState';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useThemeStore } from '@/stores';
import { getAuthFileIcon } from '@/features/authFiles/constants';
import { providerLabel } from '@/features/dashboard/utils';
import { formatCompactNumber } from '@/utils/format';
import { Segmented } from './components/Segmented';
import { UsageChart, type ChartSeries } from './components/UsageChart';
import { useUsageOverview } from './hooks/useUsageOverview';
import {
  USAGE_RANGES,
  formatShare,
  formatUsd,
  type UsageMetric,
  type UsageRange,
} from './usageModel';
import styles from './overview.module.scss';

const PROVIDER_COLORS: Record<string, string> = {
  claude: '#d97757',
  antigravity: '#8b7cf6',
  codex: '#10a37f',
  gemini: '#4c8df6',
  'gemini-cli': '#4c8df6',
  vertex: '#4c8df6',
  aistudio: '#4c8df6',
  xai: '#a1a1aa',
  grok: '#a1a1aa',
  qwen: '#615ced',
  kimi: '#e5a13b',
  copilot: '#6e7681',
};
const FALLBACK_COLORS = ['#2fb3a1', '#e0679b', '#c9a227', '#5aa1d8', '#9d7ad6', '#6fb05a'];

const colorFor = (provider: string, index: number) =>
  PROVIDER_COLORS[provider] ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length];

const RANGE_KEYS: Record<UsageRange, string> = {
  '24h': 'overview.range_24h',
  '7d': 'overview.range_7d',
  '30d': 'overview.range_30d',
  '90d': 'overview.range_90d',
};

type BreakdownView = 'model' | 'day';

export function OverviewPage() {
  const { t, i18n } = useTranslation();
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const [range, setRange] = useState<UsageRange>('30d');
  const [metric, setMetric] = useState<UsageMetric>('tokens');
  const [provider, setProvider] = useState('');
  const [breakdown, setBreakdown] = useState<BreakdownView>('model');

  const { connected, loading, error, overview, window, providers, refresh } = useUsageOverview(
    range,
    provider
  );
  useHeaderRefresh(refresh, connected);

  const labelFor = (id: string) => providerLabel(id, t('overview.unknown_provider'));
  const iconFor = (id: string) => getAuthFileIcon(id, resolvedTheme);
  const isCost = metric === 'cost';
  const formatMetric = (value: number) => (isCost ? formatUsd(value) : formatCompactNumber(value));

  const providerIndex = useMemo(() => {
    const ids = [...new Set([...providers, ...(overview?.providers.map((p) => p.provider) ?? [])])];
    return new Map(ids.map((id, index) => [id, index]));
  }, [providers, overview]);

  const providerOptions = useMemo(
    () => [
      { value: '', label: t('overview.all_providers') },
      ...providers.map((id) => ({ value: id, label: labelFor(id) })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providers, t]
  );

  const chartSeries: ChartSeries[] = useMemo(
    () =>
      (overview?.providers ?? []).map((entry) => ({
        id: entry.provider,
        label: labelFor(entry.provider),
        color: colorFor(entry.provider, providerIndex.get(entry.provider) ?? 0),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [overview, providerIndex, t]
  );

  /** Fully unpriced providers show a dash; partly priced ones are marked as a lower bound. */
  const providerCost = (entry: { cost: number; hasUnpriced: boolean }) => {
    if (!entry.hasUnpriced) return formatUsd(entry.cost);
    if (entry.cost === 0) return '—';
    return `${formatUsd(entry.cost)} ${t('overview.partial_cost_mark')}`;
  };

  const hourly = window?.bucket === 'hour';
  const locale = i18n.language;
  const formatTick = (time: number) =>
    hourly
      ? new Date(time).toLocaleTimeString(locale, { hour: 'numeric' })
      : new Date(time).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  const formatTooltipTime = (time: number) =>
    hourly
      ? new Date(time).toLocaleString(locale, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : new Date(time).toLocaleDateString(locale, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        });

  const dayRows = useMemo(() => {
    if (!overview) return [];
    return overview.series.tokens
      .map((point, index) => {
        const costPoint = overview.series.cost[index];
        const tokens = Object.values(point.values).reduce((sum, value) => sum + value, 0);
        const cost = Object.values(costPoint?.values ?? {}).reduce((sum, value) => sum + value, 0);
        return { t: point.t, tokens, cost };
      })
      .filter((row) => row.tokens > 0)
      .reverse();
  }, [overview]);

  const header = (
    <header className={styles.toolbar}>
      <div className={styles.crumbs}>
        <h1 className={styles.title}>{t('overview.title')}</h1>
        <span className={styles.crumbSep} aria-hidden="true">
          /
        </span>
        <Select
          value={provider}
          options={providerOptions}
          onChange={setProvider}
          ariaLabel={t('overview.provider_filter')}
          size="sm"
        />
      </div>
      <div className={styles.controls}>
        <Segmented
          value={range}
          options={USAGE_RANGES.map((value) => ({ value, label: t(RANGE_KEYS[value]) }))}
          onChange={setRange}
          ariaLabel={t('overview.range_label')}
        />
        <Segmented
          value={metric}
          options={[
            { value: 'cost', label: t('overview.metric_cost') },
            { value: 'tokens', label: t('overview.metric_tokens') },
          ]}
          onChange={setMetric}
          ariaLabel={t('overview.metric_label')}
        />
      </div>
    </header>
  );

  if (error && !overview) {
    return (
      <div className={styles.page}>
        {header}
        <EmptyState
          title={
            error === 'unauthorized'
              ? t('overview.error_unauthorized_title')
              : t('overview.error_unavailable_title')
          }
          description={
            error === 'unauthorized'
              ? t('overview.error_unauthorized_body')
              : t('overview.error_unavailable_body')
          }
        />
      </div>
    );
  }

  if (!overview) {
    return (
      <div className={styles.page} aria-busy={loading}>
        {header}
        <div className={styles.placeholder}>{t('overview.loading')}</div>
      </div>
    );
  }

  const totalTokens = overview.totals.total;
  const headline = isCost ? formatUsd(overview.cost) : formatCompactNumber(totalTokens);
  const tokenTypes = [
    { key: 'uncached', label: t('overview.type_input'), value: overview.totals.uncached },
    { key: 'cacheRead', label: t('overview.type_cache_read'), value: overview.totals.cacheRead },
    { key: 'cacheWrite', label: t('overview.type_cache_write'), value: overview.totals.cacheWrite },
    { key: 'output', label: t('overview.type_output'), value: overview.totals.output },
    ...(overview.totals.unclassified > 0
      ? [
          {
            key: 'unclassified',
            label: t('overview.type_unclassified'),
            value: overview.totals.unclassified,
          },
        ]
      : []),
  ];
  const chartTitle = isCost
    ? hourly
      ? t('overview.chart_hourly_cost')
      : t('overview.chart_daily_cost')
    : hourly
      ? t('overview.chart_hourly_tokens')
      : t('overview.chart_daily_tokens');
  const maxModelTokens = overview.models[0]?.totals.total ?? 0;
  const maxModelCost = Math.max(0, ...overview.models.map((model) => model.cost ?? 0));

  return (
    <div className={styles.page} aria-busy={loading}>
      {header}

      {totalTokens === 0 ? (
        <EmptyState title={t('overview.empty_title')} description={t('overview.empty_body')} />
      ) : (
        <>
          <section className={styles.hero}>
            <div className={styles.summary}>
              <div className={styles.headline}>{headline}</div>
              <div className={styles.sessions}>
                {t('overview.sessions', { count: overview.sessions })}
                {' · '}
                {t('overview.requests', { count: overview.totals.requests })}
              </div>

              <ul className={styles.providerList}>
                {overview.providers.map((entry) => {
                  const icon = iconFor(entry.provider);
                  const color = colorFor(entry.provider, providerIndex.get(entry.provider) ?? 0);
                  return (
                    <li key={entry.provider} className={styles.providerItem}>
                      <div className={styles.providerHead}>
                        <span className={styles.dot} style={{ background: color }} />
                        {icon ? <img src={icon} alt="" className={styles.providerIcon} /> : null}
                        <span className={styles.providerName}>{labelFor(entry.provider)}</span>
                        <span className={styles.providerSessions}>
                          {t('overview.sessions', { count: entry.sessions })}
                        </span>
                        <span className={styles.providerValue}>
                          {isCost ? providerCost(entry) : formatCompactNumber(entry.totals.total)}
                        </span>
                      </div>
                      <div className={styles.providerMeta}>
                        {isCost
                          ? t('overview.share_of_cost', {
                              share: formatShare(entry.cost, overview.cost),
                            })
                          : t('overview.share_of_tokens', {
                              share: formatShare(entry.totals.total, totalTokens),
                            })}
                        {' · '}
                        {isCost ? formatCompactNumber(entry.totals.total) : providerCost(entry)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className={styles.chartBlock}>
              <h2 className={styles.sectionTitle}>{chartTitle}</h2>
              <UsageChart
                points={isCost ? overview.series.cost : overview.series.tokens}
                series={chartSeries}
                formatValue={formatMetric}
                formatTick={formatTick}
                formatTooltipTime={formatTooltipTime}
                ariaLabel={chartTitle}
              />
            </div>
          </section>

          <section>
            <h2 className={styles.sectionTitle}>{t('overview.totals')}</h2>
            <dl className={styles.totals}>
              <div>
                <dt>{t('overview.total_processed')}</dt>
                <dd>{formatCompactNumber(totalTokens)}</dd>
              </div>
              <div>
                <dt>{t('overview.total_cached')}</dt>
                <dd>{formatCompactNumber(overview.totals.cacheRead)}</dd>
              </div>
              <div>
                <dt>{t('overview.total_uncached')}</dt>
                <dd>{formatCompactNumber(overview.totals.uncached)}</dd>
              </div>
              <div>
                <dt>{t('overview.total_output')}</dt>
                <dd>{formatCompactNumber(overview.totals.output)}</dd>
              </div>
              <div>
                <dt>{t('overview.total_savings')}</dt>
                <dd>{formatUsd(overview.cacheSavings)}</dd>
              </div>
            </dl>
          </section>

          <section>
            <h2 className={styles.sectionTitle}>{t('overview.by_type')}</h2>
            <div className={styles.typeBar} role="img" aria-label={t('overview.by_type')}>
              {tokenTypes.map((type) =>
                type.value > 0 ? (
                  <span
                    key={type.key}
                    className={`${styles.typeSegment} ${styles[`type_${type.key}`]}`}
                    style={{ flexGrow: type.value }}
                  />
                ) : null
              )}
            </div>
            <ul className={styles.typeLegend}>
              {tokenTypes.map((type) => (
                <li key={type.key}>
                  <span className={`${styles.typeSwatch} ${styles[`type_${type.key}`]}`} />
                  {type.label}
                  <strong>{formatCompactNumber(type.value)}</strong>
                </li>
              ))}
            </ul>
          </section>

          <section>
            <div className={styles.breakdownHead}>
              <h2 className={styles.sectionTitle}>{t('overview.breakdown')}</h2>
              <Segmented
                value={breakdown}
                options={[
                  { value: 'model', label: t('overview.breakdown_model') },
                  { value: 'day', label: t(hourly ? 'overview.breakdown_hour' : 'overview.breakdown_day') },
                ]}
                onChange={setBreakdown}
                ariaLabel={t('overview.breakdown')}
              />
            </div>

            <div className={styles.tableWrap}>
              {breakdown === 'model' ? (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th className={styles.rank}>#</th>
                      <th>{t('overview.col_model')}</th>
                      <th className={styles.num}>{t('overview.col_cost')}</th>
                      <th className={styles.num}>{t('overview.col_share')}</th>
                      <th className={styles.num}>{t('overview.col_tokens')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.models.map((model, index) => {
                      const icon = iconFor(model.provider);
                      const color = colorFor(model.provider, providerIndex.get(model.provider) ?? 0);
                      const barShare = isCost
                        ? maxModelCost > 0
                          ? (model.cost ?? 0) / maxModelCost
                          : 0
                        : maxModelTokens > 0
                          ? model.totals.total / maxModelTokens
                          : 0;
                      return (
                        <tr key={`${model.provider}/${model.model}`}>
                          <td className={styles.rank}>{index + 1}</td>
                          <td>
                            <div className={styles.modelCell}>
                              {icon ? <img src={icon} alt="" className={styles.providerIcon} /> : null}
                              <span className={styles.modelName}>{model.model}</span>
                            </div>
                            <span
                              className={styles.modelBar}
                              style={{
                                background: color,
                                width: `max(12px, ${(barShare * 40).toFixed(2)}%)`,
                              }}
                              aria-hidden="true"
                            />
                          </td>
                          <td className={styles.num}>
                            {model.cost === null ? '—' : formatUsd(model.cost)}
                          </td>
                          <td className={styles.num}>
                            {isCost
                              ? model.cost === null
                                ? '—'
                                : formatShare(model.cost, overview.cost)
                              : formatShare(model.totals.total, totalTokens)}
                          </td>
                          <td className={styles.num}>{formatCompactNumber(model.totals.total)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>{t(hourly ? 'overview.col_hour' : 'overview.col_day')}</th>
                      <th className={styles.num}>{t('overview.col_cost')}</th>
                      <th className={styles.num}>{t('overview.col_share')}</th>
                      <th className={styles.num}>{t('overview.col_tokens')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dayRows.map((row) => (
                      <tr key={row.t}>
                        <td>{formatTooltipTime(row.t)}</td>
                        <td className={styles.num}>{formatUsd(row.cost)}</td>
                        <td className={styles.num}>
                          {isCost
                            ? formatShare(row.cost, overview.cost)
                            : formatShare(row.tokens, totalTokens)}
                        </td>
                        <td className={styles.num}>{formatCompactNumber(row.tokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <p className={styles.footnote}>
              {t('overview.cost_note')}
              {overview.unpricedModels.length > 0
                ? ` ${t('overview.unpriced_note', { models: overview.unpricedModels.join(', ') })}`
                : ''}
            </p>
          </section>
        </>
      )}
    </div>
  );
}
