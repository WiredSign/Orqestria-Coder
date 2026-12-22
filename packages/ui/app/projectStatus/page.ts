import { getLocale, m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../../src/client/api';
import { h } from '../../src/dom';
import { statusIcon as icon } from './icons';
import { envName } from '../publish/overview';
import { renderStatusTarget, summaryLabel, type StatusActions } from './view';
import { targetSummary } from './model';
import type { ProjectStatus } from './types';
import './status.css';

const READ_INTERVAL_MS = 15_000;
interface PageActions { openTask?: (id: string) => void }

/** The runtime owns sampling; this page reads snapshots and exposes the user controls. */
export class ProjectStatusPage {
  private projectId: string | null = null;
  private targetId: string | null = null;
  private generation = 0;
  private visible = false;
  private reading = false;
  private measuring = false;
  private mutating = false;
  private readRevision = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private snapshot: ProjectStatus | null = null;
  private failed = false;
  private readonly onVisibility = () => {
    this.clearTimer();
    if (document.visibilityState === 'visible' && this.visible) void this.read();
  };

  constructor(private readonly root: HTMLElement, private readonly client: OrqestriaClient, private readonly actions: PageActions = {}) {}

  async show(projectId: string | null, targetId: string | null = null): Promise<void> {
    this.hide();
    this.visible = true; this.projectId = projectId; this.targetId = targetId; this.snapshot = null; this.failed = false;
    if (!projectId) { this.root.replaceChildren(h('p', { class: 'ps-empty__body' }, m.status_choose_project())); return; }
    document.addEventListener('visibilitychange', this.onVisibility);
    this.root.replaceChildren(h('p', { class: 'ps-empty__body', role: 'status' }, m.common_loading()));
    await this.read();
  }

  hide(): void {
    this.visible = false; this.generation++; this.reading = false; this.measuring = false; this.mutating = false; this.readRevision++;
    this.clearTimer(); document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private clearTimer(): void { if (this.timer !== null) clearTimeout(this.timer); this.timer = null; }
  private schedule(): void {
    this.clearTimer();
    if (this.visible && !this.mutating && document.visibilityState !== 'hidden') this.timer = setTimeout(() => void this.read(), READ_INTERVAL_MS);
  }
  private async read(): Promise<void> {
    if (!this.visible || !this.projectId || this.reading || this.measuring || this.mutating) return;
    const generation = this.generation;
    this.reading = true;
    const revision = this.readRevision;
    try {
      const snapshot = await this.client.projectStatus(this.projectId);
      if (generation !== this.generation || revision !== this.readRevision || !this.visible) return;
      this.snapshot = snapshot; this.failed = false; this.draw(true);
    } catch {
      if (generation !== this.generation || revision !== this.readRevision || !this.visible) return;
      this.failed = true; this.draw(true);
    } finally {
      if (generation === this.generation) { this.reading = false; this.schedule(); }
    }
  }
  private async measure(): Promise<void> {
    if (!this.projectId || this.measuring || this.reading || this.mutating || !this.visible) return;
    const generation = this.generation;
    this.measuring = true; this.draw(true);
    try {
      const snapshot = await this.client.refreshProjectStatus(this.projectId);
      if (generation !== this.generation || !this.visible) return;
      this.snapshot = snapshot; this.failed = false;
    } catch { if (generation === this.generation) this.failed = true; }
    finally {
      if (generation === this.generation) { this.measuring = false; this.draw(true); this.schedule(); }
    }
  }

  private draw(preserveSetup: boolean): void {
    const state = this.snapshot;
    const oldSetups = new Map(preserveSetup ? [...this.root.querySelectorAll<HTMLDetailsElement>('.ps-setup[open]')].map((setup) => [setup.dataset.targetId!, setup] as const) : []);
    const activeField = [...oldSetups.values()].some((setup) => setup.contains(document.activeElement)) ? document.activeElement as HTMLElement : null;
    const selection = activeField instanceof HTMLInputElement && activeField.type === 'password' ? { start: activeField.selectionStart, end: activeField.selectionEnd, direction: activeField.selectionDirection } : null;
    const oldFocus = this.root.querySelector<HTMLElement>('.ps-chart__canvas:focus');
    const focusedMetric = oldFocus?.closest<HTMLElement>('.ps-metric');
    const focusSource = oldFocus?.closest<HTMLElement>('.ps-source')?.dataset.source;
    const focusTarget = oldFocus?.closest<HTMLElement>('.ps-target')?.dataset.targetId;
    const wrapper = h('section', { class: 'ps-page' });
    const refresh = h('button', { type: 'button', class: 'cai-button', disabled: this.measuring || this.mutating || !state?.targets.some((target) => target.configured && target.monitoring) }, icon('bx-refresh'), this.measuring ? m.status_refreshing() : m.status_refresh());
    refresh.addEventListener('click', () => void this.measure());
    if (this.failed) wrapper.append(h('p', { class: 'ps-error', role: 'alert' }, icon('bx-error-circle'), m.status_read_failed()));
    if (!state) { this.root.replaceChildren(wrapper); return; }
    const targets = state.targets.filter((target) => target.configured).sort((a, b) => Number(a.environment === 'test') - Number(b.environment === 'test'));
    if (!targets.length) {
      wrapper.append(h('div', { class: 'ps-empty' }, icon('bx-stats'), h('h2', {}, m.status_empty_title()), h('a', { class: 'cai-button cai-button--dark', href: '#/publish/setup/live' }, m.status_connect_setup())));
      this.root.replaceChildren(wrapper); return;
    }
    const selected = targets.find((target) => target.id === this.targetId) ?? targets[0]!;
    if (this.targetId && this.targetId !== selected.id) wrapper.append(h('p', { class: 'ps-error', role: 'status' }, m.status_target_unavailable()));
    const environments = [...new Set(targets.map((target) => target.environment))];
    if (environments.length > 1) {
      const tabs = h('nav', { class: 'ps-targets', 'aria-label': m.status_environment() });
      for (const environment of environments) {
        const members = targets.filter((target) => target.environment === environment);
        const summaries = members.map((target) => targetSummary(target));
        const summary = summaries.includes('attention') ? 'attention' : summaries.every((state) => state === 'paused') ? 'paused'
          : summaries.every((state) => state === 'ready') ? 'ready' : summaries.every((state) => state === 'unavailable' || state === 'paused') ? 'unavailable' : 'partial';
        tabs.append(h('a', { class: 'ps-target-tab', href: `#/project-status/${encodeURIComponent(members[0]!.id)}`, ...(environment === selected.environment ? { 'aria-current': 'page' } : {}) },
          h('span', { class: 'ps-target-tab__state', 'data-state': summary, 'aria-hidden': 'true' }),
          h('strong', {}, envName(environment)),
          h('span', { class: 'visually-hidden' }, summaryLabel(summary))));
      }
      wrapper.append(tabs);
    }
    const window = h('div', { class: 'ps-window' },
      h('span', {}, icon('bx-time-five'), m.status_window({ minutes: new Intl.NumberFormat(getLocale()).format(state.retentionMs / 60_000) })),
      h('span', { class: 'ps-window__cadence' }, h('span', { class: 'ps-window__separator', 'aria-hidden': 'true' }), m.status_cadence()));
    wrapper.append(h('header', { class: 'ps-toolbar' }, window, refresh));
    const projectId = this.projectId!;
    const generation = this.generation;
    const apply = async (request: () => Promise<ProjectStatus>): Promise<void> => {
      if (this.mutating || generation !== this.generation) return;
      this.mutating = true; this.readRevision++; this.clearTimer();
      const buttons = [...this.root.querySelectorAll<HTMLButtonElement>('button')];
      const disabled = buttons.map((button) => button.disabled);
      for (const button of buttons) button.disabled = true;
      try {
        const updated = await request();
        if (generation !== this.generation || !this.visible) return;
        this.snapshot = updated; this.mutating = false; this.draw(false);
      } finally {
        if (generation === this.generation) {
          this.mutating = false;
          buttons.forEach((button, index) => { button.disabled = disabled[index]!; });
          const refreshButton = this.root.querySelector<HTMLButtonElement>('.ps-toolbar button'); // i18n-ignore: a CSS selector
          if (refreshButton) refreshButton.disabled = !this.snapshot?.targets.some((target) => target.configured && target.monitoring);
          this.schedule();
        }
      }
    };
    const targetActions: StatusActions = {
      save: (id, input) => apply(() => this.client.configureProjectStatusApplication(projectId, id, input)),
      disconnect: (id) => apply(() => this.client.disconnectProjectStatusApplication(projectId, id)),
      monitoring: (id, enabled) => apply(() => this.client.setProjectStatusMonitoring(projectId, id, enabled)),
      addTask: () => this.client.addProjectStatusApplicationTask(projectId),
      openTask: (id) => this.actions.openTask?.(id),
    };
    for (const target of targets.filter((target) => target.environment === selected.environment)) {
      const content = renderStatusTarget(target, targetActions, Date.now(), state.retentionMs);
      const oldSetup = oldSetups.get(target.id);
      if (oldSetup) content.querySelector('.ps-setup')?.replaceWith(oldSetup);
      wrapper.append(content);
    }
    if (this.measuring || this.mutating) for (const button of wrapper.querySelectorAll<HTMLButtonElement>('button')) button.disabled = true;
    this.root.replaceChildren(wrapper);
    if (activeField?.isConnected) {
      activeField.focus({ preventScroll: true });
      if (selection && activeField instanceof HTMLInputElement) activeField.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
    }
    if (focusedMetric) {
      const match = [...wrapper.querySelectorAll<HTMLElement>('.ps-metric')].find((metric) => metric.dataset.metric === focusedMetric.dataset.metric && metric.dataset.scope === focusedMetric.dataset.scope && metric.closest<HTMLElement>('.ps-source')?.dataset.source === focusSource && metric.closest<HTMLElement>('.ps-target')?.dataset.targetId === focusTarget);
      match?.querySelector<HTMLElement>('.ps-chart__canvas')?.focus({ preventScroll: true });
    }
  }
}
