import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthStore } from '@/stores';
import {
  UsageCollectorError,
  usageCollectorApi,
  type UsageSummary,
} from '@/services/api/usageCollector';
import { buildUsageOverview, rangeWindow, type UsageOverview, type UsageRange } from '../usageModel';

const AUTO_REFRESH_MS = 60_000;

export type UsageLoadError = UsageCollectorError['kind'] | null;

interface LoadedSample {
  key: string;
  summary: UsageSummary;
  window: ReturnType<typeof rangeWindow>;
}

export function useUsageOverview(range: UsageRange, provider: string) {
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);
  const connected = connectionStatus === 'connected';

  // A sample belongs to one connection and query; a stale one is never shown for another.
  const queryKey = `${apiBase}\u0000${managementKey}\u0000${range}\u0000${provider}`;
  const [sample, setSample] = useState<LoadedSample | null>(null);
  const [error, setError] = useState<{ key: string; kind: UsageLoadError } | null>(null);
  const [loading, setLoading] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (!connected || !apiBase || !managementKey) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const span = rangeWindow(range);
    setLoading(true);
    try {
      const summary = await usageCollectorApi.getSummary(
        apiBase,
        managementKey,
        { from: span.from, to: span.to, bucket: span.bucket, provider: provider || undefined },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setSample({ key: queryKey, summary, window: span });
      setError(null);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError({
        key: queryKey,
        kind: caught instanceof UsageCollectorError ? caught.kind : 'unavailable',
      });
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setLoading(false);
      }
    }
  }, [connected, apiBase, managementKey, range, provider, queryKey]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, AUTO_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [load]);

  const current = sample?.key === queryKey ? sample : null;
  const overview: UsageOverview | null = useMemo(
    () => (current ? buildUsageOverview(current.summary, current.window) : null),
    [current]
  );

  // Keep the last provider list across filter changes so the filter can switch back.
  const providers = sample?.summary.providers ?? [];

  return {
    connected,
    loading,
    error: error?.key === queryKey ? error.kind : null,
    overview,
    window: current?.window ?? null,
    providers,
    refresh: load,
  };
}
