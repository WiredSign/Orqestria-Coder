/**
 * Topbar summary of the machine load, next to the search: CPU and memory with a one-minute trend
 * each. While the machine is busy (fewer agents run at the same time) the pill turns red with an
 * alert icon, and the metric over its limit draws its trend in red. A click opens the System page,
 * where the five-minute charts and the limits are (systemLoad.ts).
 */
import { getLocale, m } from '@orqestria/i18n';
import type { SystemLoad } from '../src/client/api';
import { h, icon } from '../src/dom';

type Metric = 'cpu' | 'ram';

const SVG = 'http://www.w3.org/2000/svg';
/** One minute of 2-second samples; the trend is drawn in pixels, 0–100% bottom to top. */
const SAMPLES = 30;
const W = 36;
const H = 16;
const GB = 1024 ** 3;

const percent = (n: number) => `${Math.round(n)}%`;
/** Gigabytes with at most one decimal, in the current language's notation (40.9, 40,9). */
const gb = (bytes: number) => new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1, useGrouping: false }).format(Math.round((bytes / GB) * 10) / 10);
/** "CPU over 85% and memory over 90%" in the current language. */
const and = (list: string[]) => (list.length ? list.reduce((first, second) => m.system_and({ first, second })) : '');

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

function segment(metric: Metric, label: string) {
  const value = h('span', { class: 'load-chip__value' }, '—');
  const area = svg('path', { class: 'load-chip__area', d: '' });
  const line = svg('path', { class: 'load-chip__line', d: '' });
  const spark = svg('svg', { class: 'load-chip__spark', viewBox: `0 0 ${W} ${H}`, width: String(W), height: String(H), 'aria-hidden': 'true' });
  spark.append(area, line);
  // The space keeps "CPU 26%" two words for assistive technology; the flex gap does the spacing.
  const el = h('span', { class: 'load-chip__metric', 'data-metric': metric }, h('span', { class: 'load-chip__name' }, label), ' ', value, spark);

  function update(samples: number[], current: number | null, over: boolean): void {
    value.textContent = current === null ? '—' : percent(current);
    el.classList.toggle('is-over', over);
    const recent = samples.slice(-SAMPLES);
    // Newest on the right; a shorter history starts part of the way in, so the time scale holds.
    const x = (i: number) => ((SAMPLES - recent.length + i) / (SAMPLES - 1)) * W;
    const y = (v: number) => 1 + (1 - Math.min(Math.max(v, 0), 100) / 100) * (H - 2);
    const points = recent.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    line.setAttribute('d', points.length ? `M${points.join('L')}` : '');
    area.setAttribute('d', points.length ? `M${x(0).toFixed(1)},${H}L${points.join('L')}L${W},${H}Z` : '');
  }

  return { el, update };
}

/** Each accessible name holds the chip's visible words in order, CPU … RAM …, so speech input finds it (WCAG 2.5.3). */
const noReading = () => `${m.system_chip_no_reading()} ${m.system_chip_open()}`;

export class LoadChip {
  readonly el: HTMLButtonElement;
  private readonly cpu = segment('cpu', 'CPU');
  private readonly ram = segment('ram', 'RAM');
  private readonly alert = icon('bx-error', 'load-chip__alert');

  constructor(options: { onOpen: () => void }) {
    this.alert.hidden = true;
    this.el = h('button', { type: 'button', class: 'load-chip', 'data-level': 'unknown', 'aria-label': noReading() },
      this.alert, this.cpu.el, h('span', { class: 'load-chip__divider', 'aria-hidden': 'true' }), this.ram.el);
    this.el.addEventListener('click', () => options.onOpen());
  }

  update(load: SystemLoad): void {
    const c = load.current;
    const busy = load.busy;
    this.cpu.update(load.history.map((s) => s.cpu), c?.cpuPercent ?? null, busy.includes('cpu'));
    this.ram.update(load.history.map((s) => s.ram), c?.ramPercent ?? null, busy.includes('ram'));
    this.el.dataset.level = !c ? 'unknown' : busy.length ? 'busy' : 'ok';
    this.alert.hidden = !busy.length;
    if (!c) {
      this.el.setAttribute('aria-label', noReading());
      return;
    }
    const t = load.thresholds;
    const over = and(busy.map((r) => (r === 'cpu' ? m.system_chip_cpu_over({ limit: t.cpuPercent }) : m.system_chip_memory_over({ limit: t.ramPercent }))));
    const state = busy.length ? m.system_chip_busy({ over, count: load.agents.waiting }) : m.system_chip_normal();
    const summary = m.system_chip_summary({ cpu: percent(c.cpuPercent), ram: percent(c.ramPercent), used: gb(c.ramUsedBytes), total: gb(c.ramTotalBytes), state });
    this.el.setAttribute('aria-label', `${summary} ${m.system_chip_open()}`);
    this.el.title = summary;
  }
}
