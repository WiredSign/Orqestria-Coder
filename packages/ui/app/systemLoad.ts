/**
 * System page "Machine load": CPU and memory of this machine, live (a sample every 2 seconds,
 * the last five minutes), and the limits above which fewer agents run at the same time.
 * The card polls while it is on screen and stops by itself once it is replaced.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type LoadSample, type OrqestriaClient, type RuntimeSettings, type SystemLoad } from '../src/client/api';
import { h, icon } from '../src/dom';

type Metric = 'cpu' | 'ram';
type LimitKey = 'load.cpuPercent' | 'load.ramPercent' | 'load.maxAgentsWhenBusy';

const NS = 'http://www.w3.org/2000/svg';
const POLL_MS = 2000;
/** The chart always spans five minutes of 2-second samples; newer samples enter on the right. */
const SLOTS = 150;
const GB = 1024 ** 3;

/** The limits on the card, with their labels in the current language. */
function limits(): Array<{ key: LimitKey; label: string; min: number; max: number; unit: string }> {
  return [
    { key: 'load.cpuPercent', label: m.system_load_cpu_limit(), min: 10, max: 100, unit: '%' },
    { key: 'load.ramPercent', label: m.system_load_memory_limit(), min: 10, max: 100, unit: '%' },
    { key: 'load.maxAgentsWhenBusy', label: m.system_load_busy_agents(), min: 1, max: 20, unit: '' },
  ];
}

/** Gigabytes with at most one decimal, in the current language's notation (28.8, 28,8). */
const gb = (bytes: number) => new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1, useGrouping: false }).format(Math.round((bytes / GB) * 10) / 10);
const percent = (n: number) => `${Math.round(n)}%`;
/** "CPU and memory" in the current language. */
const and = (list: string[]) => (list.length ? list.reduce((first, second) => m.system_and({ first, second })) : '');

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

function limitsOf(load: SystemLoad): Record<LimitKey, number> {
  const t = load.thresholds;
  return { 'load.cpuPercent': t.cpuPercent, 'load.ramPercent': t.ramPercent, 'load.maxAgentsWhenBusy': t.maxAgentsWhenBusy };
}

function limitText(key: LimitKey, value: number): string {
  if (key === 'load.maxAgentsWhenBusy') return String(value);
  return value >= 100 ? m.system_load_limit_off() : `${value}%`;
}

/** One metric: its figure, a five-minute line chart with the limit, and a crosshair readout. */
function metricTile(metric: Metric, label: string) {
  const value = h('span', { class: 'load-value' }, '—');
  const detail = h('span', { class: 'load-detail' });
  const flag = h('span', { class: 'kb-pill kb-pill--red load-flag', hidden: true }, icon('bx-error'), m.system_load_over_limit());
  const sub = h('span', { class: 'load-sub' });

  const grid = svg('g', { class: 'load-grid' });
  for (const y of [0, 50, 100]) grid.appendChild(svg('line', { x1: 0, x2: SLOTS - 1, y1: y, y2: y, 'vector-effect': 'non-scaling-stroke' }));
  const area = svg('path', { class: 'load-area', d: '' });
  const line = svg('path', { class: 'load-line', d: '', 'vector-effect': 'non-scaling-stroke' });
  const limit = svg('line', { class: 'load-limit', x1: 0, x2: SLOTS - 1, y1: 0, y2: 0, 'vector-effect': 'non-scaling-stroke' });
  const plot = svg('svg', { viewBox: `0 0 ${SLOTS - 1} 100`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  plot.append(grid, area, limit, line);

  const limitLabel = h('span', { class: 'load-limit-label' });
  const endDot = h('span', { class: 'load-dot', hidden: true });
  const cross = h('span', { class: 'load-cross', hidden: true });
  const hoverDot = h('span', { class: 'load-dot load-dot--hover', hidden: true });
  const tip = h('span', { class: 'load-tip', hidden: true });
  const chart = h('div', { class: 'load-chart', tabindex: 0 }, plot, limitLabel, endDot, cross, hoverDot, tip);
  const ticks = h('div', { class: 'load-ticks', 'aria-hidden': 'true' }, h('span', {}, '100%'), h('span', {}, '50%'), h('span', {}, '0%'));

  const tile = h('div', { class: 'load-tile', 'data-metric': metric },
    h('div', { class: 'load-tile__head' }, h('span', { class: 'load-label' }, label), flag),
    h('div', { class: 'load-figure' }, value, detail),
    sub,
    h('div', { class: 'load-plot' }, ticks, chart),
    h('div', { class: 'load-axis', 'aria-hidden': 'true' }, h('span', {}, m.system_load_five_min_ago()), h('span', {}, m.system_load_now())));

  let samples: number[] = [];
  let times: string[] = [];
  /** Selected sample, counted back from the newest; it stays at the same place as samples slide in. */
  let selected: number | null = null;

  const xOf = (i: number) => SLOTS - samples.length + i;
  const place = (el: HTMLElement, i: number) => {
    el.style.left = `${(xOf(i) / (SLOTS - 1)) * 100}%`;
    el.style.top = `${100 - samples[i]!}%`;
  };

  function showSelection(): void {
    const i = selected === null ? -1 : samples.length - 1 - selected;
    const visible = i >= 0 && i < samples.length;
    cross.hidden = hoverDot.hidden = tip.hidden = !visible;
    if (!visible) return;
    place(hoverDot, i);
    cross.style.left = hoverDot.style.left;
    const at = new Date(times[i]!);
    tip.replaceChildren(h('strong', {}, percent(samples[i]!)), h('span', {}, Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString(getLocale())));
    tip.style.left = hoverDot.style.left;
    tip.classList.toggle('load-tip--left', xOf(i) > SLOTS * 0.6);
  }

  function setLimit(threshold: number): void {
    const off = threshold >= 100;
    limit.style.display = off ? 'none' : '';
    limit.setAttribute('y1', String(100 - threshold));
    limit.setAttribute('y2', String(100 - threshold));
    limitLabel.textContent = off ? m.system_load_no_limit() : m.system_load_limit_at({ threshold });
    limitLabel.style.top = `${off ? 0 : 100 - threshold}%`;
    // Near the top the label would run into the text above the chart: it goes under the line.
    limitLabel.classList.toggle('load-limit-label--below', off || threshold > 85);
  }

  function update(history: LoadSample[], current: number | null, average: number | null, threshold: number, over: boolean, detailText: string): void {
    samples = history.map((s) => s[metric]);
    times = history.map((s) => s.at);
    value.textContent = current === null ? '—' : percent(current);
    detail.textContent = detailText;
    flag.hidden = !over;
    sub.textContent = average === null ? m.system_load_no_reading() : m.system_load_average({ average: percent(average) });
    const points = samples.map((v, i) => `${xOf(i)},${100 - v}`);
    line.setAttribute('d', points.length ? `M${points.join('L')}` : '');
    area.setAttribute('d', points.length ? `M${xOf(0)},100L${points.join('L')}L${SLOTS - 1},100Z` : '');
    endDot.hidden = !samples.length;
    if (samples.length) place(endDot, samples.length - 1);
    setLimit(threshold);
    const low = samples.length ? Math.min(...samples) : null;
    const high = samples.length ? Math.max(...samples) : null;
    chart.setAttribute('aria-label', current === null || low === null
      ? m.system_load_chart_no_reading({ label })
      : m.system_load_chart_label({ label, now: percent(current), low: percent(low), high: percent(high!) }));
    showSelection();
  }

  chart.addEventListener('pointermove', (event) => {
    if (!samples.length) return;
    const box = chart.getBoundingClientRect();
    const x = Math.round(((event.clientX - box.left) / Math.max(1, box.width)) * (SLOTS - 1));
    selected = Math.min(samples.length - 1, Math.max(0, SLOTS - 1 - x));
    showSelection();
  });
  chart.addEventListener('pointerleave', () => {
    selected = null;
    showSelection();
  });
  chart.addEventListener('keydown', (event) => {
    if (!samples.length) return;
    const step = event.key === 'ArrowLeft' ? 1 : event.key === 'ArrowRight' ? -1 : 0;
    if (event.key === 'Escape') selected = null;
    else if (step) selected = Math.min(samples.length - 1, Math.max(0, (selected ?? 0) + step));
    else return;
    event.preventDefault();
    showSelection();
  });
  chart.addEventListener('blur', () => {
    selected = null;
    showSelection();
  });

  return { tile, update, setLimit };
}

export function loadCard(client: OrqestriaClient, initial: SystemLoad): HTMLElement {
  const status = h('span', { class: 'kb-pill load-status' });
  const agents = h('p', { class: 'dash-muted load-agents' });
  const cpu = metricTile('cpu', 'CPU');
  const ram = metricTile('ram', m.system_load_memory());

  const inputs = new Map<LimitKey, HTMLInputElement>();
  const outputs = new Map<LimitKey, HTMLElement>();
  const saved = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  /** The limits as the runtime last reported them. */
  let server = limitsOf(initial);
  /** Limits being dragged, and saved values no poll has confirmed yet: polls leave their slider alone. */
  const dragging = new Set<LimitKey>();
  const pending = new Map<LimitKey, number>();
  const shown = (key: LimitKey) => (dragging.has(key) || pending.has(key) ? Number(inputs.get(key)!.value) : server[key]);

  function showLimit(key: LimitKey, value: number): void {
    inputs.get(key)!.value = String(value);
    outputs.get(key)!.textContent = limitText(key, value);
    if (key === 'load.cpuPercent') cpu.setLimit(value);
    if (key === 'load.ramPercent') ram.setLimit(value);
  }

  const controls = h('div', { class: 'load-limits' }, ...limits().map((f) => {
    const input = h('input', { type: 'range', name: f.key, min: f.min, max: f.max, step: 1, value: String(server[f.key]), 'aria-label': f.label });
    const output = h('output', { class: 'load-limits__value' }, limitText(f.key, server[f.key]));
    inputs.set(f.key, input);
    outputs.set(f.key, output);
    input.addEventListener('input', () => {
      dragging.add(f.key);
      showLimit(f.key, Number(input.value));
    });
    input.addEventListener('change', async () => {
      const value = Number(input.value);
      dragging.delete(f.key);
      pending.set(f.key, value);
      error.textContent = '';
      saved.textContent = '';
      try {
        await client.updateSettings({ [f.key]: value } as Partial<RuntimeSettings>);
        saved.textContent = m.system_saved();
      } catch (err) {
        pending.delete(f.key);
        showLimit(f.key, server[f.key]);
        error.textContent = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
      }
    });
    return h('label', { class: 'load-limits__field' }, h('span', { class: 'load-limits__label' }, f.label, output), input);
  }));

  const card = h('section', { class: 'int-card load-card', 'aria-label': m.system_load_title() },
    h('div', { class: 'load-card__head' }, h('h2', {}, icon('bx-chip'), m.system_load_title()), status),
    agents,
    h('div', { class: 'load-tiles' }, cpu.tile, ram.tile),
    h('h3', { class: 'kb-section-title' }, m.system_load_limits()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.system_load_limits_intro()),
    controls,
    error,
    saved);

  function update(load: SystemLoad): void {
    const busy = load.busy;
    status.className = `kb-pill load-status kb-pill--${!load.current ? 'gray' : busy.length ? 'red' : 'green'}`;
    status.replaceChildren(
      icon(!load.current ? 'bx-time' : busy.length ? 'bx-error' : 'bx-check-circle'),
      !load.current ? m.system_load_no_reading() : busy.length ? m.system_load_busy({ what: and(busy.map((r) => (r === 'cpu' ? 'CPU' : m.system_load_memory_lower()))) }) : m.system_load_normal());
    const a = load.agents;
    const counts = a.waiting ? m.system_load_agents_running_waiting({ count: a.running, waiting: a.waiting }) : m.system_load_agents_running({ count: a.running });
    const rule = busy.length
      ? a.limited ? m.system_load_agents_busy_limited({ max: a.maxWhenBusy }) : m.system_load_agents_busy({ max: a.maxWhenBusy })
      : m.system_load_agents_normal({ max: a.maxWhenBusy });
    agents.textContent = `${counts} ${rule}`;
    server = limitsOf(load);
    for (const key of inputs.keys()) {
      if (pending.get(key) === server[key]) pending.delete(key);
      if (!dragging.has(key) && !pending.has(key)) showLimit(key, server[key]);
    }
    const c = load.current;
    cpu.update(load.history, c?.cpuPercent ?? null, load.average?.cpuPercent ?? null, shown('load.cpuPercent'), busy.includes('cpu'), m.system_load_cores({ count: load.cores }));
    ram.update(load.history, c?.ramPercent ?? null, load.average?.ramPercent ?? null, shown('load.ramPercent'), busy.includes('ram'), c ? m.system_load_ram_of({ used: gb(c.ramUsedBytes), total: gb(c.ramTotalBytes) }) : '');
  }
  update(initial);

  let inFlight = false;
  const timer = setInterval(() => {
    if (!card.isConnected) {
      clearInterval(timer);
      return;
    }
    if (inFlight || document.hidden || card.closest('[hidden]')) return;
    inFlight = true;
    client.systemLoad()
      .then((load) => {
        card.classList.remove('is-stale');
        update(load);
      })
      .catch(() => card.classList.add('is-stale'))
      .finally(() => {
        inFlight = false;
      });
  }, POLL_MS);
  return card;
}
