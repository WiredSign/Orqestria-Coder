import { PROVIDERS, QUOTA_FRESH_MS, type ProviderStatus } from '../providerMonitor.ts';
import { cliReadiness, type ProviderHealth } from '../providerHealth.ts';
import type { LoadStatus } from '../systemLoad.ts';
export function providerObservations(statuses: readonly ProviderStatus[], health: readonly ProviderHealth[], now = Date.now()) {
  return { providers: PROVIDERS.map(provider => {
    const state = statuses.find(row => row.provider === provider), probe = health.find(row => row.provider === provider);
    return { provider, health: cliReadiness(probe ? [probe] : null, provider) ?? 'unknown', checkedAt: probe?.checkedAt ?? null,
      held: state?.held ? { until: state.held.until } : null, paused: state?.paused ?? null,
      degraded: state?.degraded ? { until: state.degraded.until, failures: state.degraded.failures } : null,
      softLimited: state?.softLimited ?? null, running: state?.running ?? null, waiting: state?.waiting ?? null, limit: state?.limit ?? null,
      effectiveConcurrency: state?.advisoryQuota.effectiveConcurrency ?? null,
      quota: { freshness: state?.advisoryQuota.freshness ?? 'unknown', observedAt: state?.advisoryQuota.observedAt ?? null, remainingTokens: null,
        windows: (state?.quota ?? []).map(q => ({ window: q.window, usedPercent: q.usedPercent, resetsAt: q.resetsAt, observedAt: q.observedAt,
          freshness: Number.isFinite(Date.parse(q.observedAt)) && now - Date.parse(q.observedAt) <= QUOTA_FRESH_MS ? 'measured' : 'stale' })) },
    };
  }) };
}
export function systemObservation(load: LoadStatus, statuses: readonly ProviderStatus[], now = Date.now()) {
  const current = load.current;
  return { current: current ? { cpuPercent: current.cpuPercent, ramUsedBytes: current.ramUsedBytes, ramTotalBytes: current.ramTotalBytes, ramPercent: current.ramPercent, at: current.at } : null,
    freshness: !current ? 'unknown' : now - Date.parse(current.at) > load.intervalSeconds * 3000 ? 'stale' : 'measured',
    average: load.average ? { cpuPercent: load.average.cpuPercent, ramPercent: load.average.ramPercent } : null,
    limits: { cpuPercent: load.thresholds.cpuPercent, ramPercent: load.thresholds.ramPercent, maxAgentsWhenBusy: load.thresholds.maxAgentsWhenBusy },
    cores: load.cores, intervalSeconds: load.intervalSeconds, windowSeconds: load.windowSeconds,
    concurrency: statuses.length ? { running: statuses.reduce((n, row) => n + row.running, 0), waiting: statuses.reduce((n, row) => n + row.waiting, 0), limit: statuses.reduce((n, row) => n + row.limit, 0) } : null,
  };
}
