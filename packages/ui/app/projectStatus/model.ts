import type { MetricKey, MetricReading, MetricScope, SourceState, StatusSource, StatusTarget } from './types';

export const MAX_GAP_MS = 90_000;
export interface Point { at: number; value: number }

/** Missing values and interrupted collection split a line instead of implying continuity. */
export function seriesFor(source: StatusSource, key: MetricKey, scope: MetricScope): Point[][] {
  const segments: Point[][] = [];
  let current: Point[] | null = null;
  for (const sample of source.samples) {
    const reading = sample.readings.find((item) => item.key === key && item.scope === scope);
    const at = Date.parse(sample.at);
    if (!reading || !Number.isFinite(reading.value) || !Number.isFinite(at)) { current = null; continue; }
    const previous = current?.at(-1);
    if (!current || (previous && (at - previous.at > MAX_GAP_MS || at <= previous.at))) {
      current = []; segments.push(current);
    }
    current.push({ at, value: reading.value });
  }
  return segments;
}

export function sourceState(source: StatusSource, now = Date.now()): SourceState {
  if (source.state !== 'ready') return source.state;
  if (!source.lastSuccessAt || !Number.isFinite(Date.parse(source.lastSuccessAt))) return 'waiting';
  return now - Date.parse(source.lastSuccessAt) > MAX_GAP_MS ? 'stale' : 'ready';
}

export type TargetSummary = 'ready' | 'partial' | 'attention' | 'unavailable' | 'paused';
export function targetSummary(target: StatusTarget, now = Date.now()): TargetSummary {
  if (!target.monitoring) return 'paused';
  const states = target.sources.map((source) => sourceState(source, now));
  if (states.some((state) => ['error', 'stale', 'denied'].includes(state))) return 'attention';
  if (!states.some((state) => state === 'ready')) return 'unavailable';
  return states.some((state) => state !== 'ready') ? 'partial' : 'ready';
}

/** A formerly working metric stays visible even if the latest source sample omits it. */
export function availableMetrics(source: StatusSource): MetricReading[] {
  const metrics = new Map<string, MetricReading>();
  for (const sample of source.samples) for (const reading of sample.readings) {
    if (Number.isFinite(reading.value)) metrics.set(`${reading.scope}:${reading.key}`, reading);
  }
  return [...metrics.values()];
}
