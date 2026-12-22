/**
 * The right panel of the launch dialog (app/launchDialog.ts): a dark terminal with tabs, built on
 * the ARIA tab pattern. "Plan" shows the plan's lines; "Setup" and one tab per service show their
 * log. A log tab is filled once from the server when it is first shown (the dialog asks, this
 * panel holds the lines that arrive meanwhile), and grows from `launch.log` after that. Every log
 * keeps its last 64 KiB, the rule of the server's ring buffer.
 */
import { m } from '@orqestria/i18n';
import { h } from '../src/dom';

/** The Plan tab. A recipe id is lowercase letters, digits and dashes, so no service tab can be called this. */
export const PLAN_TAB = ':plan';
export const LOG_LIMIT_BYTES = 64 * 1024;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** The end of `text` that fits in `limit` bytes, never starting inside a character. */
function lastBytes(text: string, limit: number): string {
  const bytes = encoder.encode(text);
  let start = Math.max(0, bytes.length - limit);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return new TextDecoder().decode(bytes.subarray(start));
}

/** The lines of one log tab: the oldest go once the text (with a newline between lines) passes the limit. */
export class LogBuffer {
  private readonly limit: number;
  private readonly lines: Array<{ text: string; bytes: number }> = [];
  private bytes = 0;

  constructor(limitBytes: number = LOG_LIMIT_BYTES) {
    this.limit = Math.max(1, Math.floor(limitBytes));
  }

  push(line: string): void {
    const entry = { text: line, bytes: byteLength(line) };
    if (this.lines.length > 0) this.bytes += 1;
    this.lines.push(entry);
    this.bytes += entry.bytes;
    while (this.bytes > this.limit && this.lines.length > 1) {
      const dropped = this.lines.shift()!;
      this.bytes -= dropped.bytes + 1;
    }
    if (this.bytes > this.limit) {
      // One line alone is over the limit: its end is what is kept.
      entry.text = lastBytes(entry.text, this.limit);
      entry.bytes = byteLength(entry.text);
      this.bytes = entry.bytes;
    }
  }

  tail(count: number): string[] {
    return this.lines.slice(-count).map((line) => line.text);
  }

  text(): string {
    return this.lines.map((line) => line.text).join('\n');
  }
}

/** How many lines at the start of `lines` repeat the end of `tail`. */
function overlap(tail: string[], lines: string[]): number {
  for (let k = Math.min(tail.length, lines.length); k > 0; k--) {
    let same = true;
    for (let i = 0; i < k && same; i++) same = tail[tail.length - k + i] === lines[i];
    if (same) return k;
  }
  return 0;
}

/** What a line of the Plan tab is, for its colour: a note, a numbered step, a service, the address. */
function lineKind(line: string): string {
  if (line.startsWith('#')) return 'note';
  if (line.startsWith('→')) return 'open';
  if (line.startsWith('▶')) return 'service';
  return /^\d/.test(line) ? 'step' : 'detail';
}

export interface TerminalTab {
  key: string;
  label: string;
  /** A dot on the tab: green while its service is alive, red when it (or the setup) failed. */
  status?: 'alive' | 'failed' | null;
}

export interface LaunchTerminalOptions {
  /** Makes the ids of the tabs and the panel unique in the page. */
  idPrefix: string;
  /** A tab became the shown one (by a click, a key, or the dialog choosing it). */
  onShow: (key: string) => void;
}

export class LaunchTerminal {
  readonly el: HTMLDivElement;
  private readonly list: HTMLDivElement;
  private readonly panel: HTMLPreElement;
  private readonly d: LaunchTerminalOptions;
  private tabs: TerminalTab[] = [];
  private active = PLAN_TAB;
  private plan: string[] | null = null;
  private planNote = '';
  private readonly logs = new Map<string, LogBuffer>();
  /** Tabs whose earlier text is on its way: the lines that arrive meanwhile wait here. */
  private readonly held = new Map<string, string[]>();
  /** Tabs filled from the server: the next lines may repeat the end of what came back. */
  private readonly filled = new Set<string>();

  constructor(o: LaunchTerminalOptions) {
    this.d = o;
    this.list = h('div', { class: 'launch__tabs', role: 'tablist', 'aria-label': m.launch_tabs_label() });
    this.panel = h('pre', { class: 'launch__panel', role: 'tabpanel', id: `${o.idPrefix}-panel`, tabindex: 0 });
    this.el = h('div', { class: 'launch__term' }, this.list, this.panel);
    this.list.addEventListener('keydown', (event) => this.onKeydown(event));
  }

  get activeKey(): string {
    return this.active;
  }

  /**
   * Shows these tabs. `preferred` is shown when given (and present); otherwise the shown tab stays,
   * unless it is gone, and then the first one is shown.
   */
  setTabs(tabs: TerminalTab[], preferred?: string): void {
    this.tabs = tabs;
    const keys = tabs.map((tab) => tab.key);
    const next = preferred !== undefined && keys.includes(preferred) ? preferred : keys.includes(this.active) ? this.active : (keys[0] ?? PLAN_TAB);
    const changed = next !== this.active;
    this.active = next;
    this.renderTabs();
    this.renderPanel();
    if (changed) this.d.onShow(next);
  }

  select(key: string, focus = false): void {
    if (!this.tabs.some((tab) => tab.key === key)) return;
    const changed = key !== this.active;
    this.active = key;
    this.renderTabs();
    this.renderPanel();
    if (focus) this.tabButton(key)?.focus();
    if (changed) this.d.onShow(key);
  }

  /** The Plan tab's lines; without any, `note` says why. */
  setPlan(lines: string[] | null, note: string): void {
    this.plan = lines;
    this.planNote = note;
    if (this.active === PLAN_TAB) this.renderPanel();
  }

  append(key: string, lines: string[]): void {
    const held = this.held.get(key);
    if (held) {
      held.push(...lines);
      return;
    }
    let buffer = this.logs.get(key);
    let fresh = lines;
    if (buffer && this.filled.has(key)) {
      fresh = lines.slice(overlap(buffer.tail(lines.length), lines));
      if (fresh.length > 0) this.filled.delete(key);
    }
    if (fresh.length === 0) return;
    if (!buffer) {
      buffer = new LogBuffer();
      this.logs.set(key, buffer);
    }
    for (const line of fresh) buffer.push(line);
    if (key === this.active) this.renderPanel(true);
  }

  /** The earlier text of a tab is being fetched: lines that arrive now wait for it. */
  beginFill(key: string): void {
    if (!this.held.has(key)) this.held.set(key, []);
  }

  /** The earlier text arrived: it replaces what the tab had, and the lines that waited follow it. */
  fill(key: string, text: string): void {
    const held = this.held.get(key) ?? [];
    this.held.delete(key);
    const buffer = new LogBuffer();
    for (const line of text === '' ? [] : text.split('\n')) buffer.push(line);
    this.logs.set(key, buffer);
    this.filled.add(key);
    if (held.length > 0) this.append(key, held);
    if (key === this.active) this.renderPanel(true);
  }

  /** The earlier text could not be fetched: the lines that waited are shown as they are. */
  cancelFill(key: string): void {
    const held = this.held.get(key) ?? [];
    this.held.delete(key);
    if (held.length > 0) this.append(key, held);
  }

  text(key: string): string {
    return this.logs.get(key)?.text() ?? '';
  }

  /** A new start, or another target: every log starts empty. */
  reset(): void {
    this.logs.clear();
    this.held.clear();
    this.filled.clear();
  }

  // ------------------------------------------------------------------ rendering

  private tabId(index: number): string {
    return `${this.d.idPrefix}-tab-${index}`;
  }

  private tabButton(key: string): HTMLButtonElement | null {
    return [...this.list.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.dataset.key === key) ?? null;
  }

  private renderTabs(): void {
    const focused = this.list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    this.list.replaceChildren(...this.tabs.map((tab, index) => {
      const selected = tab.key === this.active;
      const button = h('button', {
        type: 'button', role: 'tab', class: 'launch__tab', id: this.tabId(index), 'data-key': tab.key,
        'aria-selected': String(selected), 'aria-controls': this.panel.id, tabindex: selected ? 0 : -1,
      },
      tab.status ? h('i', { class: 'launch__tab-dot', 'data-status': tab.status, 'aria-hidden': 'true' }) : null,
      h('span', { class: 'launch__tab-name' }, tab.label),
      tab.status ? h('span', { class: 'visually-hidden' }, tab.status === 'alive' ? m.launch_tab_alive() : m.launch_tab_failed()) : null);
      button.addEventListener('click', () => this.select(tab.key));
      return button;
    }));
    const index = this.tabs.findIndex((tab) => tab.key === this.active);
    if (index >= 0) this.panel.setAttribute('aria-labelledby', this.tabId(index));
    if (focused) this.tabButton(focused)?.focus();
  }

  /** `follow`: new lines arrived; the view stays at the end if it was there. */
  private renderPanel(follow = false): void {
    const panel = this.panel;
    const atEnd = panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 8;
    if (this.active === PLAN_TAB) {
      panel.dataset.kind = 'plan';
      if (this.plan && this.plan.length > 0) {
        panel.replaceChildren(...this.plan.flatMap((line, i) => [i > 0 ? '\n' : '', h('span', { 'data-line': lineKind(line) }, line)]));
      } else {
        panel.replaceChildren(h('span', { class: 'launch__muted' }, this.planNote));
      }
      return;
    }
    panel.dataset.kind = 'log';
    const text = this.text(this.active);
    if (text === '') panel.replaceChildren(h('span', { class: 'launch__muted' }, this.held.has(this.active) ? '' : m.launch_log_empty()));
    else panel.textContent = text;
    if (!follow || atEnd) panel.scrollTop = panel.scrollHeight;
  }

  private onKeydown(event: KeyboardEvent): void {
    const keys = this.tabs.map((tab) => tab.key);
    const at = keys.indexOf(this.active);
    const last = keys.length - 1;
    const moves: Record<string, number> = { ArrowRight: at >= last ? 0 : at + 1, ArrowLeft: at <= 0 ? last : at - 1, Home: 0, End: last };
    const next = moves[event.key];
    if (next === undefined || keys[next] === undefined) return;
    event.preventDefault();
    this.select(keys[next]!, true);
  }
}
