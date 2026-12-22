import { getLocale, m } from '@orqestria/i18n';
import { h } from '../../src/dom';
import { statusIcon as icon } from './icons';
import { ApiError } from '../../src/client/api';
import { providerName } from '../publish/texts';
import { availableMetrics, seriesFor, sourceState, targetSummary, type TargetSummary } from './model';
import type { MetricKey, MetricReading, MetricScope, SourceKind, SourceReason, SourceState, StatusSource, StatusTarget } from './types';

export const metricLabel = (key: MetricKey, scope?: MetricScope): string => key === 'memory.limit' && scope === 'host' ? m.status_memory_host_total() : ({
  'disk.used': m.status_disk_used(), 'disk.available': m.status_disk_available(), 'disk.total': m.status_disk_total(),
  'disk.inodesUsed': m.status_disk_inodes_used(), 'disk.inodesTotal': m.status_disk_inodes_total(),
  'cpu.percent': m.status_cpu(), 'memory.used': m.status_memory_used(), 'memory.limit': m.status_memory_limit(),
  'http.requests': m.status_requests(), 'http.duration': m.status_http_duration(), 'http.errors': m.status_errors(),
  'db.calls': m.status_db_calls(), 'db.duration': m.status_db_duration(), 'db.slow': m.status_db_slow(),
})[key];
export const scopeLabel = (scope: MetricScope): string => ({ filesystem: m.status_scope_filesystem(), host: m.status_scope_host(), container: m.status_scope_container(), process: m.status_scope_process() })[scope];
export const sourceLabel = (kind: SourceKind): string => ({ ssh: m.status_source_ssh(), sftp: m.status_source_sftp(), application: m.status_source_application(), provider: m.status_source_provider() })[kind];
export const stateLabel = (state: SourceState): string => ({ ready: m.status_state_ready(), waiting: m.status_state_waiting(), stale: m.status_state_stale(), error: m.status_state_error(), unsupported: m.status_state_unsupported(), denied: m.status_state_denied() })[state];
export const summaryLabel = (state: TargetSummary): string => ({ paused: m.status_summary_paused(), ready: m.status_summary_ready(), partial: m.status_summary_partial(), attention: m.status_summary_attention(), unavailable: m.status_summary_unavailable() })[state];
const reasonLabel = (reason: SourceReason): string => ({ not_configured: m.status_reason_not_configured(), unsupported: m.status_reason_unsupported(), permission: m.status_reason_permission(), credentials: m.status_reason_credentials(), connection: m.status_reason_connection(), invalid_response: m.status_reason_invalid_response(), runner_update: m.status_reason_runner_update(), subscription: m.status_reason_subscription(), target_not_ready: m.status_reason_target_not_ready(), limit: m.status_reason_limit() })[reason];
const number = (value: number, digits = 1) => new Intl.NumberFormat(getLocale(), { maximumFractionDigits: digits }).format(value);
export const timeLabel = (at: string | number): string => new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(at));
const dateTimeLabel = (at: string): string => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(at));
export function formatValue(value: number, unit: MetricReading['unit']): string {
  if (unit === 'percent') return new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 1 }).format(value / 100);
  if (unit === 'ms') return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: 'millisecond', maximumFractionDigits: 1 }).format(value);
  if (unit === 'per_second') return m.status_per_second({ value: number(value, 2) });
  if (unit === 'bytes') {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; // i18n-ignore: standardized IEC unit symbols
    const order = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, value)) / 10)));
    return `${number(value / 1024 ** order)} ${units[order]}`;
  }
  return number(value, 0);
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

/** Each segment contains measured points only. A single reading is a dot, never a fake trend. */
export function metricChart(source: StatusSource, key: MetricKey, scope: MetricScope, now = Date.now(), retentionMs = 900_000): HTMLElement {
  const segments = seriesFor(source, key, scope);
  const points = segments.flat();
  const reading = availableMetrics(source).find((item) => item.key === key && item.scope === scope)!;
  const start = now - retentionMs;
  const end = Math.max(now, points.at(-1)?.at ?? now);
  const maximum = Math.max(key === 'http.errors' ? 1 : 0, ...points.map((point) => point.value), 0.01) * 1.15;
  const ceiling = key === 'cpu.percent' || key === 'http.errors' ? Math.max(100, maximum) : maximum;
  const x = (at: number) => Math.max(0, Math.min(600, 600 * (at - start) / Math.max(1, end - start)));
  const y = (value: number) => 110 - Math.max(0, Math.min(100, 100 * value / ceiling));
  const label = m.status_metric_scope({ metric: metricLabel(key, scope), scope: scopeLabel(scope) });
  const latest = points.at(-1);
  const canvas = svg('svg', { viewBox: '0 0 600 120', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  for (const ordinate of [10, 60, 110]) canvas.append(svg('line', { x1: 0, x2: 600, y1: ordinate, y2: ordinate, class: 'ps-chart__grid' }));
  for (const segment of segments) {
    const kept = segment.filter((point) => point.at >= start);
    if (!kept.length) continue;
    const path = kept.map((point, index) => `${index ? 'L' : 'M'}${x(point.at).toFixed(2)},${y(point.value).toFixed(2)}`).join(' ');
    if (kept.length > 1) canvas.append(svg('path', { d: `${path}L${x(kept.at(-1)!.at)},110L${x(kept[0]!.at)},110Z`, class: 'ps-chart__area' }));
    canvas.append(svg('path', { d: path, class: 'ps-chart__line', 'vector-effect': 'non-scaling-stroke' }));
    for (const point of kept) canvas.append(svg('circle', { cx: x(point.at), cy: y(point.value), r: 3, class: 'ps-chart__dot', 'vector-effect': 'non-scaling-stroke' }));
  }
  const crosshair = svg('line', { x1: 0, x2: 0, y1: 0, y2: 120, class: 'ps-chart__crosshair', visibility: 'hidden' });
  canvas.append(crosshair);
  const selection = h('output', { class: 'ps-chart__selection', 'aria-live': 'polite' });
  const chart = h('div', { class: 'ps-chart__canvas', tabindex: 0, role: 'group', 'aria-label': m.status_chart_label({ label, value: latest ? formatValue(latest.value, reading.unit) : stateLabel('waiting') }) }, canvas);
  let selected: number | null = null;
  const select = (index: number | null) => {
    selected = index;
    const point = index === null ? undefined : points[index];
    if (!point) { crosshair.setAttribute('visibility', 'hidden'); selection.textContent = ''; return; }
    crosshair.setAttribute('visibility', 'visible');
    crosshair.setAttribute('x1', String(x(point.at))); crosshair.setAttribute('x2', String(x(point.at)));
    selection.textContent = m.status_chart_selection({ time: timeLabel(point.at), value: formatValue(point.value, reading.unit) });
  };
  chart.addEventListener('pointermove', (event) => {
    if (!points.length) return;
    const box = chart.getBoundingClientRect();
    const at = start + (event.clientX - box.left) / Math.max(1, box.width) * (end - start);
    select(points.reduce((best, point, index) => Math.abs(point.at - at) < Math.abs(points[best]!.at - at) ? index : best, 0));
  });
  chart.addEventListener('pointerleave', () => { if (document.activeElement !== chart) select(null); });
  chart.addEventListener('focus', () => select(points.length - 1));
  chart.addEventListener('blur', () => select(null));
  chart.addEventListener('keydown', (event) => {
    if (!points.length) return;
    if (event.key === 'Escape') select(null);
    else if (event.key === 'ArrowLeft') select(Math.max(0, (selected ?? points.length) - 1));
    else if (event.key === 'ArrowRight') select(Math.min(points.length - 1, (selected ?? points.length - 2) + 1));
    else if (event.key === 'Home') select(0);
    else if (event.key === 'End') select(points.length - 1);
    else return;
    event.preventDefault();
  });
  return h('div', { class: 'ps-chart' },
    h('div', { class: 'ps-chart__ceiling', 'aria-hidden': 'true' }, formatValue(ceiling, reading.unit)), chart,
    h('div', { class: 'ps-chart__axis', 'aria-hidden': 'true' }, h('span', {}, timeLabel(start)), h('span', {}, m.status_now())), selection);
}

function metricPanel(source: StatusSource, reading: MetricReading, now: number, retentionMs: number): HTMLElement {
  const sample = [...source.samples].reverse().find((item) => item.readings.some((r) => r.key === reading.key && r.scope === reading.scope))!;
  const current = sample.readings.find((item) => item.key === reading.key && item.scope === reading.scope)!;
  const companion = (key: MetricKey) => sample.readings.find((item) => item.scope === reading.scope && item.key === key);
  const total = current.key === 'disk.used' || current.key === 'disk.available' ? companion('disk.total') : current.key === 'memory.used' ? companion('memory.limit') : current.key === 'disk.inodesUsed' ? companion('disk.inodesTotal') : undefined;
  const available = current.key === 'disk.used' ? companion('disk.available') : undefined;
  const outdated = sourceState(source, now) !== 'ready' || sample.at !== source.samples.at(-1)?.at;
  const detail = total ? (available ? m.status_available_of({ available: formatValue(available.value, available.unit), total: formatValue(total.value, total.unit) }) : current.key === 'memory.used' && current.scope === 'host' ? m.status_memory_host_of({ used: formatValue(current.value, current.unit), total: formatValue(total.value, total.unit) }) : m.status_used_of({ used: formatValue(current.value, current.unit), total: formatValue(total.value, total.unit) })) : '';
  const lowDisk = total && available && total.value > 0 && available.value / total.value < 0.1;
  const ratio = total && total.value > 0 ? Math.max(0, Math.min(100, current.value / total.value * 100)) : null;
  return h('article', { class: 'ps-metric', 'data-metric': reading.key, 'data-scope': reading.scope, 'data-outdated': outdated ? 'true' : 'false' },
    h('header', { class: 'ps-metric__head' }, h('h4', {}, metricLabel(reading.key, reading.scope)), h('span', { class: 'ps-scope' }, scopeLabel(reading.scope))),
    h('div', { class: 'ps-metric__figure' }, h('strong', {}, formatValue(current.value, current.unit)), outdated ? h('span', { class: 'ps-badge', 'data-state': 'stale' }, m.status_state_stale()) : null),
    detail ? h('p', { class: 'ps-metric__detail' }, detail) : null,
    outdated ? h('p', { class: 'ps-metric__note' }, m.status_last_success({ time: dateTimeLabel(sample.at) })) : null,
    ratio !== null ? h('div', { class: 'ps-capacity', 'aria-hidden': 'true', 'data-low': lowDisk ? 'true' : 'false' }, h('span', { style: `width:${ratio}%` })) : null,
    metricChart(source, reading.key, reading.scope, now, retentionMs),
    reading.key === 'cpu.percent' ? h('p', { class: 'ps-metric__note' }, reading.scope === 'host' ? m.status_cpu_host_note() : reading.scope === 'container' ? m.status_cpu_container_note() : m.status_cpu_process_note()) : null,
    reading.key === 'memory.used' && reading.scope === 'host' ? h('p', { class: 'ps-metric__note' }, m.status_memory_host_note()) : null,
    reading.key === 'memory.used' && reading.scope === 'container' && total ? h('p', { class: 'ps-metric__note' }, m.status_memory_container_note()) : null,
    reading.key === 'db.slow' ? h('p', { class: 'ps-metric__note' }, m.status_window_count()) : null,
    lowDisk ? h('p', { class: 'ps-notice', 'data-state': 'stale' }, icon('bx-error-circle'), h('span', {}, h('strong', {}, m.status_low_disk()), ' ', m.status_low_disk_hint())) : null);
}

function sourceSection(source: StatusSource, now: number, retentionMs: number): HTMLElement {
  const metrics = availableMetrics(source);
  const has = (key: MetricKey, scope: MetricScope) => metrics.some((item) => item.key === key && item.scope === scope);
  const visible = metrics.filter((item) => !(
    (item.key === 'disk.total' && (has('disk.used', item.scope) || has('disk.available', item.scope))) ||
    (item.key === 'disk.available' && has('disk.used', item.scope)) ||
    (item.key === 'memory.limit' && has('memory.used', item.scope)) ||
    (item.key === 'disk.inodesTotal' && has('disk.inodesUsed', item.scope))));
  const state = sourceState(source, now);
  return h('section', { class: `ps-source${visible.length ? '' : ' ps-source--compact'}`, 'data-source': source.kind },
    h('header', { class: 'ps-source__head' },
      h('div', { class: 'ps-source__identity' }, icon(source.kind === 'application' ? 'bx-code-block' : source.kind === 'sftp' ? 'bx-hard-drive' : 'bx-server'),
        h('div', {}, h('h3', {}, sourceLabel(source.kind)), h('p', {}, source.lastSuccessAt ? m.status_last_success({ time: dateTimeLabel(source.lastSuccessAt) }) : m.status_never_measured()))),
      h('span', { class: 'ps-badge', 'data-state': state }, stateLabel(state))),
    source.reason ? h('p', { class: 'ps-source__reason', 'data-state': state }, reasonLabel(source.reason)) : null,
    visible.length ? h('div', { class: 'ps-metrics' }, ...visible.map((reading) => metricPanel(source, reading, now, retentionMs))) : null,
    visible.some((item) => item.scope === 'filesystem') ? h('p', { class: 'ps-source__footnote' }, icon('bx-info-circle'), m.status_disk_scope_note()) : null);
}

export interface StatusActions {
  save: (targetId: string, input: { endpoint: string; token?: string }) => Promise<unknown>;
  disconnect: (targetId: string) => Promise<unknown>;
  addTask: () => Promise<{ id: string }>;
  monitoring?: (targetId: string, enabled: boolean) => Promise<unknown>;
  openTask?: (id: string) => void;
}
function applicationSetup(target: StatusTarget, actions: StatusActions): HTMLElement {
  const endpoint = h('input', { type: 'url', name: 'endpoint', required: true, autocomplete: 'off', spellcheck: 'false', value: target.application.endpoint ?? '' });
  const token = h('input', { type: 'password', name: 'token', minlength: 32, required: !target.application.configured, autocomplete: 'new-password', spellcheck: 'false' });
  endpoint.addEventListener('input', () => { token.required = !target.application.configured || endpoint.value.trim() !== target.application.endpoint; });
  const feedback = h('p', { class: 'ps-setup__feedback', role: 'status' });
  const save = h('button', { class: 'cai-button cai-button--dark', type: 'submit' }, m.status_connect());
  const disconnect = h('button', { class: 'cai-button', type: 'button', hidden: !target.application.configured }, m.status_disconnect());
  const task = h('button', { class: 'cai-button', type: 'button' }, icon('bx-task'), m.status_app_task());
  const busy = (on: boolean) => { save.disabled = disconnect.disabled = task.disabled = on; };
  const failure = (error: unknown) => { feedback.textContent = error instanceof ApiError ? error.message : m.status_action_failed(); feedback.setAttribute('role', 'alert'); };
  const form = h('form', { class: 'ps-setup__form' },
    h('label', { class: 'ps-field' }, h('span', {}, m.status_endpoint()), endpoint),
    h('label', { class: 'ps-field' }, h('span', {}, m.status_token()), token, h('small', {}, m.status_token_hint())),
    h('div', { class: 'ps-setup__actions' }, save, disconnect));
  form.addEventListener('submit', (event) => {
    event.preventDefault(); if (save.disabled) return;
    busy(true); feedback.textContent = '';
    const input = { endpoint: endpoint.value.trim(), ...(token.value ? { token: token.value } : {}) };
    token.value = '';
    void actions.save(target.id, input).then(() => { feedback.textContent = m.status_saved(); }).catch(failure).finally(() => busy(false));
  });
  disconnect.addEventListener('click', () => { busy(true); void actions.disconnect(target.id).catch(failure).finally(() => busy(false)); });
  task.addEventListener('click', () => {
    if (task.disabled) return; busy(true);
    void actions.addTask().then((result) => {
      const open = h('button', { class: 'cai-button', type: 'button' }, m.status_app_task_open());
      open.addEventListener('click', () => actions.openTask?.(result.id));
      feedback.replaceChildren(h('span', {}, m.status_app_task_created()), ' ', open);
    }).catch(failure).finally(() => busy(false));
  });
  return h('details', { class: 'ps-setup', 'data-target-id': target.id },
    h('summary', {}, icon('bx-plug'), target.application.configured ? m.status_app_manage() : m.status_app_setup(), icon('bx-chevron-down')),
    h('div', { class: 'ps-setup__body' }, h('p', {}, m.status_app_hint()), task, form, feedback));
}

export function renderStatusTarget(target: StatusTarget, actions: StatusActions, now = Date.now(), retentionMs = 900_000): HTMLElement {
  const state = targetSummary(target, now);
  const monitoring = h('button', { type: 'button', class: `cai-button${target.monitoring ? '' : ' cai-button--dark'}`, 'data-action': 'monitoring' }, icon(target.monitoring ? 'bx-pause' : 'bx-play'), target.monitoring ? m.status_monitoring_pause() : m.status_monitoring_start());
  const feedback = h('p', { class: 'ps-target__feedback', role: 'alert', hidden: true });
  monitoring.addEventListener('click', () => {
    monitoring.disabled = true;
    void actions.monitoring?.(target.id, !target.monitoring).catch((error: unknown) => {
      feedback.hidden = false; feedback.textContent = error instanceof ApiError ? error.message : m.status_action_failed();
    }).finally(() => { monitoring.disabled = false; });
  });
  return h('div', { class: 'ps-target', 'data-target-id': target.id },
    h('header', { class: 'ps-target__head' },
      h('div', {}, h('h2', {}, target.component), h('p', {}, h('span', { class: 'ps-environment', 'data-env': target.environment }, target.environment === 'live' ? m.publish_env_live() : m.publish_env_test()), h('span', {}, providerName(target.provider)), h('span', { class: 'ps-target__id', title: target.id }, target.destination ?? target.id))),
      h('div', { class: 'ps-target__controls' }, h('span', { class: 'ps-badge', 'data-state': state }, summaryLabel(state)), monitoring)),
    h('p', { class: 'ps-monitoring-note' }, target.monitoring ? m.status_monitoring_active() : m.status_monitoring_paused()), feedback,
    ...target.sources.map((source) => sourceSection(source, now, retentionMs)), applicationSetup(target, actions),
    h('p', { class: 'ps-chart-note' }, icon('bx-time-five'), m.status_chart_gap_note()));
}
