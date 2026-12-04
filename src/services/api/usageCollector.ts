/**
 * Usage collector client. The collector is a separate service, not part of the Management
 * API: it stores CLIProxyAPI's usage stream and is served on the same host under
 * `/usage-collector`, authenticated with the management key.
 */
import axios from 'axios';
import { normalizeApiBase } from '@/utils/connection';
import { isRecord } from '@/utils/helpers';

export const USAGE_COLLECTOR_PREFIX = '/usage-collector';
const USAGE_COLLECTOR_TIMEOUT_MS = 20_000;

export interface UsageSeriesRow {
  t: number;
  provider: string;
  model: string;
  requests: number;
  failed: number;
  uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  unclassified: number;
  total: number;
}

export interface UsageSummary {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  series: UsageSeriesRow[];
  sessions: { total: number; by_provider: Record<string, number> };
  providers: string[];
}

export interface UsageSummaryQuery {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  provider?: string;
}

export class UsageCollectorError extends Error {
  constructor(
    readonly kind: 'unavailable' | 'unauthorized' | 'invalid',
    message: string
  ) {
    super(message);
    this.name = 'UsageCollectorError';
  }
}

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
const str = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value.trim() : fallback;

export function normalizeUsageSummary(raw: unknown): UsageSummary {
  if (!isRecord(raw) || !Array.isArray(raw.series)) {
    throw new UsageCollectorError('invalid', 'Malformed usage summary');
  }
  const series = raw.series.filter(isRecord).map(
    (row): UsageSeriesRow => ({
      t: num(row.t),
      provider: str(row.provider, 'unknown'),
      model: str(row.model, 'unknown'),
      requests: num(row.requests),
      failed: num(row.failed),
      uncached: num(row.uncached),
      cache_read: num(row.cache_read),
      cache_write: num(row.cache_write),
      output: num(row.output),
      reasoning: num(row.reasoning),
      unclassified: num(row.unclassified),
      total: num(row.total),
    })
  );
  const sessions = isRecord(raw.sessions) ? raw.sessions : {};
  const byProviderRaw = isRecord(sessions.by_provider) ? sessions.by_provider : {};
  const byProvider: Record<string, number> = {};
  for (const [provider, count] of Object.entries(byProviderRaw)) {
    byProvider[provider] = num(count);
  }
  return {
    from: num(raw.from),
    to: num(raw.to),
    bucket: raw.bucket === 'day' ? 'day' : 'hour',
    series,
    sessions: { total: num(sessions.total), by_provider: byProvider },
    providers: Array.isArray(raw.providers)
      ? raw.providers.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      : [],
  };
}

export const usageCollectorApi = {
  async getSummary(
    apiBase: string,
    managementKey: string,
    query: UsageSummaryQuery,
    signal?: AbortSignal
  ): Promise<UsageSummary> {
    const base = normalizeApiBase(apiBase);
    if (!base) throw new UsageCollectorError('unavailable', 'No connection');
    try {
      const response = await axios.get(`${base}${USAGE_COLLECTOR_PREFIX}/v1/summary`, {
        params: {
          from: query.from,
          to: query.to,
          bucket: query.bucket,
          tz: -new Date().getTimezoneOffset(),
          ...(query.provider ? { provider: query.provider } : {}),
        },
        headers: { Authorization: `Bearer ${managementKey}` },
        timeout: USAGE_COLLECTOR_TIMEOUT_MS,
        signal,
      });
      return normalizeUsageSummary(response.data);
    } catch (error) {
      if (axios.isCancel(error)) throw error;
      if (error instanceof UsageCollectorError) throw error;
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        throw new UsageCollectorError('unauthorized', 'Collector rejected the management key');
      }
      throw new UsageCollectorError('unavailable', 'Usage collector is not reachable');
    }
  },
};
