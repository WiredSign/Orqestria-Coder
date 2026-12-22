/** ContentTrail recurring.blade.php: compact table, switches, actions and scheduling editor. */
import { getLocale, m } from '@orqestria/i18n';
import type { ScheduleDefinition, ScheduledTask } from '../../server/src/scheduledTaskTypes';
import { ApiError, type OrqestriaClient, type ProjectAgent, type ServerWorkflow } from '../src/client/api';
import { createAgentPicker, type AgentPickerOptions } from '../src/agentPicker';
import { h, icon } from '../src/dom';
import { locales } from '../src/i18n';
import { confirmAction } from '../src/render/confirmDialog';
import { renderAvatar } from '../src/render/card';
import { createRichEditor } from '../src/richEditor';
import { workflowName } from '../src/workflowNames';
import { attachHoverCard, closeHoverCards } from './gitHoverCard';

const units = { hours: m.schedule_hours, days: m.schedule_days, weeks: m.schedule_weeks, months: m.schedule_months };
const formatDate = (value: string | null) => value ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';
const number = (value: number) => new Intl.NumberFormat(getLocale()).format(value);
const localInput = (value: string) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const button = (label: string, glyph: string, className = 'cai-button') => h('button', { type: 'button', class: className, title: label, 'aria-label': label }, icon(glyph), h('span', {}, label));

export class ScheduledTasksPage {
  private readonly root: HTMLElement;
  private readonly client: OrqestriaClient;
  private readonly openItem: (id: string) => void;
  private readonly openAgent: (id: string) => void;
  private projectId: string | null = null;
  private visible = false;
  private generation = 0;
  private dialog: HTMLDialogElement | null = null;
  private agents: ProjectAgent[] = [];
  private workflows: ServerWorkflow[] = [];
  private templates: ScheduledTask[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly notice = h('p', { class: 'scheduled-notice', role: 'status', hidden: true });

  constructor(root: HTMLElement, client: OrqestriaClient, openItem: (id: string) => void, openAgent: (id: string) => void) {
    this.root = root; this.client = client; this.openItem = openItem; this.openAgent = openAgent;
  }

  async show(projectId: string | null, create = false): Promise<void> {
    closeHoverCards();
    this.visible = true;
    if (projectId !== this.projectId) this.closeDialog();
    this.projectId = projectId;
    const token = ++this.generation;
    if (!projectId) { this.root.replaceChildren(h('p', { class: 'scheduled-empty' }, m.schedule_select_project())); return; }
    this.root.replaceChildren(h('p', { role: 'status' }, m.schedule_loading()));
    try {
      const [templates, agents, workflows] = await Promise.all([
        this.client.scheduledTasks(projectId).catch(error => {
          // An already-running source runtime can serve a rebuilt UI before it has the new API.
          if (error instanceof ApiError && error.status === 404 && error.code === 'not_found') throw new Error(m.schedule_runtime_unavailable());
          throw error;
        }),
        this.client.projectAgents(projectId), this.client.workflows(),
      ]);
      if (token !== this.generation) return;
      this.templates = templates; this.agents = agents; this.workflows = workflows.filter(w => !w.archivedAt);
      this.render();
      if (create) this.edit();
    } catch (error) {
      if (token !== this.generation) return;
      const retry = button(m.schedule_retry(), 'bx-refresh');
      retry.addEventListener('click', () => void this.show(projectId, create));
      this.root.replaceChildren(h('p', { role: 'alert' }, error instanceof Error ? error.message : m.schedule_failed()),
        h('div', { class: 'scheduled-toolbar__actions' },
          h('a', { href: '#/board', class: 'cai-button' }, icon('bx-arrow-back'), m.shell_nav_board()), retry));
    }
  }

  hide(): void { this.visible = false; ++this.generation; clearTimeout(this.refreshTimer); closeHoverCards(); this.closeDialog(); }
  private showing(projectId: string): boolean { return this.visible && this.projectId === projectId; }
  refreshSoon(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { if (this.visible && !this.dialog) void this.show(this.projectId); }, 200);
  }

  private render(): void {
    const create = button(m.schedule_new(), 'bx-plus', 'cai-button cai-button--dark');
    create.addEventListener('click', () => this.edit());
    const toolbar = h('div', { class: 'scheduled-toolbar' },
      h('p', {}, m.schedule_subtitle()),
      h('div', { class: 'scheduled-toolbar__actions' }, h('a', { href: '#/board', class: 'cai-button' }, icon('bx-arrow-back'), m.shell_nav_board()), create));
    const tab = h('div', { class: 'scheduled-tabs' }, h('span', { class: 'scheduled-tabs__active' }, icon('bx-repost'), m.schedule_tab(), h('span', { class: 'scheduled-count' }, number(this.templates.length))));
    const card = h('div', { class: 'scheduled-card' });
    if (!this.templates.length) card.append(h('div', { class: 'scheduled-empty' },
      h('div', { class: 'scheduled-empty__art', 'aria-hidden': 'true' },
        h('div', { class: 'scheduled-empty__calendar' }, icon('bx-calendar')),
        h('span', { class: 'scheduled-empty__repeat' }, icon('bx-repost'))),
      h('h3', {}, m.schedule_empty()), h('p', {}, m.schedule_empty_description())));
    else {
      const body = h('tbody');
      for (const schedule of this.templates) body.append(this.row(schedule));
      card.append(h('div', { class: 'scheduled-table-wrap', tabindex: 0, role: 'region', 'aria-label': m.schedule_title() }, h('table', { class: 'scheduled-table' },
        h('thead', {}, h('tr', {}, ...[m.schedule_name(), m.schedule_recurrence(), m.schedule_next(), m.schedule_last(), m.task_meta_assignee(), m.task_meta_reviewers(), m.schedule_deadline(), m.schedule_count(), m.schedule_active(), m.schedule_actions()].map(label => h('th', { scope: 'col' }, label)))), body)));
    }
    this.root.replaceChildren(toolbar, tab, h('div', { class: 'scheduled-hint' }, icon('bx-info-circle'), m.schedule_hint()), this.notice, card);
  }

  private row(schedule: ScheduledTask): HTMLTableRowElement {
    const words = locales[getLocale()];
    const name = h('td', {}, h('strong', {}, schedule.title), h('span', { class: `scheduled-priority scheduled-priority--${schedule.priority}` }, words.priorities[schedule.priority]));
    if (schedule.lastError) name.append(h('p', { class: 'scheduled-error', role: 'status' }, m.schedule_generation_failed()));
    const count = button(number(schedule.generatedCount), 'bx-list-ul', 'scheduled-count scheduled-history');
    count.title = m.schedule_count(); count.setAttribute('aria-label', `${m.schedule_count()}: ${schedule.title}`);
    count.addEventListener('click', () => void this.history(schedule));
    const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'scheduled-switch', 'aria-label': `${m.schedule_active()}: ${schedule.title}`, title: schedule.active ? m.schedule_active() : m.schedule_paused() });
    toggle.checked = schedule.active;
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      try {
        await this.client.updateScheduledTask(schedule.projectId, schedule.id, { active: toggle.checked, expectedVersion: schedule.version });
        if (this.showing(schedule.projectId)) await this.show(schedule.projectId);
      }
      catch (error) { toggle.checked = schedule.active; if (this.showing(schedule.projectId)) this.error(error); }
      finally { toggle.disabled = false; }
    });
    const edit = button(m.schedule_edit(), 'bx-edit', 'scheduled-action scheduled-action--edit');
    edit.addEventListener('click', () => this.edit(schedule));
    const run = button(m.schedule_run(), 'bx-play', 'scheduled-action scheduled-action--run');
    run.addEventListener('click', () => void this.run(schedule));
    const archive = button(m.schedule_archive(), 'bx-archive-in', 'scheduled-action');
    archive.addEventListener('click', () => void this.archive(schedule));
    return h('tr', {}, name, h('td', {}, m.schedule_every({ amount: number(schedule.recurrenceAmount), unit: units[schedule.recurrenceInterval]() })),
      h('td', { title: formatDate(schedule.nextRunAt) }, schedule.active ? formatDate(schedule.nextRunAt) : m.schedule_paused()), h('td', {}, formatDate(schedule.lastGeneratedAt)),
      schedule.leadAgentId ? this.people([schedule.leadAgentId], m.task_meta_assignee()) : h('td', {}, m.schedule_auto()),
      schedule.reviewerAgentIds.length ? this.people(schedule.reviewerAgentIds, m.task_meta_reviewers()) : h('td', {}, '—'),
      h('td', {}, `+${number(schedule.deadlineAmount)} ${units[schedule.deadlineUnit]()}`), h('td', {}, count), h('td', {}, toggle), h('td', {}, h('div', { class: 'scheduled-actions' }, edit, run, archive)));
  }

  private people(ids: string[], label: string): HTMLTableCellElement {
    const stack = h('div', { class: 'avatar-stack scheduled-agent-stack', role: 'group', 'aria-label': label });
    for (const id of ids) {
      const agent = this.agents.find(a => a.id === id);
      if (!agent) {
        stack.append(h('span', { class: 'scheduled-agent-avatar', role: 'img', 'aria-label': m.schedule_unavailable() },
          renderAvatar({ id, name: m.schedule_unavailable() }, m.schedule_unavailable())));
        continue;
      }
      const portrait = renderAvatar(agent, '');
      portrait.removeAttribute('title');
      const link = h('button', { type: 'button', class: 'scheduled-agent-avatar', 'data-agent-id': id, 'aria-label': m.git_card_open_agent({ name: agent.name }) }, portrait);
      attachHoverCard(link, async () => h('div', { class: 'scheduled-agent-tooltip' },
        renderAvatar(agent, ''), h('strong', {}, agent.name)));
      link.addEventListener('click', () => { closeHoverCards(); this.openAgent(id); });
      stack.append(link);
    }
    return h('td', {}, stack);
  }

  private async run(schedule: ScheduledTask): Promise<void> {
    const idempotencyKey = crypto.randomUUID();
    await confirmAction({ tone: 'archive', iconName: 'bx-play', title: m.schedule_run(), body: m.schedule_run_confirm(), confirmLabel: m.schedule_run(), busyLabel: m.schedule_busy(), cancelLabel: m.schedule_cancel(),
      action: async () => { await this.client.runScheduledTask(schedule.projectId, schedule.id, idempotencyKey); return { ok: true }; },
      afterClose: () => { if (this.showing(schedule.projectId)) { this.message(m.schedule_created()); void this.show(schedule.projectId); } },
    });
  }

  private async archive(schedule: ScheduledTask): Promise<void> {
    await confirmAction({ tone: 'archive', title: m.schedule_archive(), body: m.schedule_archive_confirm(), confirmLabel: m.schedule_archive(), busyLabel: m.schedule_busy(), cancelLabel: m.schedule_cancel(),
      action: async () => { await this.client.archiveScheduledTask(schedule.projectId, schedule.id, schedule.version); return { ok: true }; },
      afterClose: () => { if (this.showing(schedule.projectId)) void this.show(schedule.projectId); },
    });
  }

  private openDialog(title: string): { dialog: HTMLDialogElement; body: HTMLElement; footer: HTMLElement } {
    closeHoverCards();
    this.closeDialog();
    const dialog = h('dialog', { class: 'scheduled-dialog', 'aria-labelledby': 'scheduled-dialog-title' });
    const close = button(m.schedule_close(), 'bx-x', 'scheduled-close');
    close.addEventListener('click', () => this.closeDialog());
    const body = h('div', { class: 'scheduled-dialog__body' });
    const footer = h('div', { class: 'scheduled-dialog__footer' });
    dialog.append(h('header', {}, h('h2', { id: 'scheduled-dialog-title' }, title), close), body, footer);
    dialog.addEventListener('close', () => { dialog.remove(); if (this.dialog === dialog) this.dialog = null; });
    document.body.append(dialog); this.dialog = dialog; dialog.showModal();
    return { dialog, body, footer };
  }
  private closeDialog(): void { this.dialog?.close(); this.dialog?.remove(); this.dialog = null; }

  private edit(schedule?: ScheduledTask): void {
    const projectId = this.projectId;
    if (!projectId) return;
    const { dialog, body, footer } = this.openDialog(schedule ? m.schedule_edit() : m.schedule_new());
    const form = h('form', { id: 'scheduled-form', class: 'scheduled-form' });
    const field = (label: string, control: HTMLElement, wide = false) => h('label', { class: `scheduled-field${wide ? ' scheduled-field--wide' : ''}` }, h('span', {}, label), control);
    const input = (name: string, type: string, value: string, extra: Record<string, string | number | boolean> = {}) => h('input', { name, type, value, required: true, ...extra });
    const select = (name: string, values: Array<[string, string]>, value: string) => {
      const el = h('select', { name }, ...values.map(([id, label]) => h('option', { value: id }, label))); el.value = value; return el;
    };
    const words = locales[getLocale()];
    const title = input('title', 'text', schedule?.title ?? '', { maxlength: 255 });
    const priority = select('priority', Object.entries(words.priorities), schedule?.priority ?? 'medium');
    const taskType = select('taskType', ['task', 'bug', 'spike'].map(key => [key, words.types[key as 'task']]), schedule?.taskType ?? 'task');
    const workflow = select('workflow', this.workflows.map(w => [w.key, workflowName(w)]), schedule?.workflow ?? this.workflows.find(w => w.defaultFor.includes('task'))?.key ?? '');
    workflow.required = true;
    if (schedule && !this.workflows.some(w => w.key === schedule.workflow)) {
      workflow.append(h('option', { value: schedule.workflow }, schedule.workflow)); workflow.value = schedule.workflow;
    }
    const agents: AgentPickerOptions['agents'] = [...this.agents];
    const selectedIds = [schedule?.leadAgentId, ...(schedule?.reviewerAgentIds ?? [])].filter((id): id is string => Boolean(id));
    // Removed selections stay visible and removable, without inventing a replacement agent.
    for (const id of selectedIds) if (!agents.some(agent => agent.id === id)) agents.push({ id, name: m.schedule_unavailable(), role: '', avatarUrl: null, active: false });
    const unavailable = Object.fromEntries(agents.filter(agent => !this.agents.some(a => a.id === agent.id && a.active && a.activeInProject)).map(agent => [agent.id, m.schedule_unavailable()]));
    const reviewerPicker = createAgentPicker({ agents, selected: schedule?.reviewerAgentIds ?? [], multiple: true, maxSelected: 4, id: 'scheduled-reviewer-picker', unavailable,
      emptyText: m.task_alloc_reviewers_empty(), addLabel: m.task_alloc_add_reviewer() });
    const reviewerField = h('div', { class: 'scheduled-field' }, h('span', {}, m.task_meta_reviewers()), reviewerPicker.el);
    const assignmentHelp = h('p', { class: 'scheduled-field--wide scheduled-help' });
    const updateAssignment = (ids: string[]) => {
      reviewerPicker.exclude(ids.length ? ids : agents.map(agent => agent.id));
      reviewerField.hidden = !ids.length;
      assignmentHelp.textContent = ids.length ? m.task_alloc_manual_help() : m.task_alloc_auto_help();
    };
    const leadPicker = createAgentPicker({ agents, selected: schedule?.leadAgentId ? [schedule.leadAgentId] : [], multiple: false, id: 'scheduled-lead-picker', unavailable,
      emptyText: m.task_alloc_auto(), addLabel: m.task_alloc_choose_lead(), onChange: updateAssignment });
    updateAssignment(leadPicker.selected());
    const editor = createRichEditor({ placeholder: m.schedule_description(), label: m.schedule_description(), markdown: schedule?.description ?? '', minHeight: 120 });
    const amount = input('recurrenceAmount', 'number', String(schedule?.recurrenceAmount ?? 1), { min: 1, max: 10000 });
    const interval = select('recurrenceInterval', Object.entries(units).map(([id, label]) => [id, label()]), schedule?.recurrenceInterval ?? 'weeks');
    interval.setAttribute('aria-label', m.schedule_unit());
    const start = input('startsAt', 'datetime-local', localInput(schedule?.startsAt ?? new Date(Date.now() + 3_600_000).toISOString()));
    const deadline = input('deadlineAmount', 'number', String(schedule?.deadlineAmount ?? 1), { min: 1, max: 10000 });
    const deadlineUnit = select('deadlineUnit', [['hours', m.schedule_hours()], ['days', m.schedule_days()]], schedule?.deadlineUnit ?? 'days');
    deadlineUnit.setAttribute('aria-label', m.schedule_deadline_unit());
    const active = h('input', { type: 'checkbox', name: 'active', role: 'switch', class: 'scheduled-switch' }); active.checked = schedule?.active ?? true;
    const error = h('p', { class: 'scheduled-error', role: 'alert', hidden: true });
    form.append(field(m.schedule_name(), title, true), field(m.schedule_priority(), priority), field(m.schedule_type(), taskType),
      field(m.schedule_workflow(), workflow, true),
      h('div', { class: 'scheduled-field scheduled-field--wide' }, h('span', {}, m.schedule_description()), editor.el),
      h('div', { class: 'scheduled-field' }, h('span', {}, m.task_meta_assignee()), leadPicker.el), reviewerField,
      assignmentHelp,
      h('section', { class: 'scheduled-timing scheduled-field--wide', 'aria-label': m.schedule_recurrence() },
        h('h3', {}, icon('bx-repost'), m.schedule_recurrence()),
        field(m.schedule_amount(), h('div', { class: 'scheduled-input-group' }, amount, interval)),
        field(m.schedule_starts(), start),
        field(m.schedule_deadline(), h('div', { class: 'scheduled-input-group' }, deadline, deadlineUnit))),
      h('p', { class: 'scheduled-field--wide scheduled-help' }, m.schedule_timezone({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone })),
      h('label', { class: 'scheduled-active-field' }, active, m.schedule_active()), error);
    body.append(form);
    const cancel = button(m.schedule_cancel(), 'bx-x'); cancel.addEventListener('click', () => this.closeDialog());
    const save = h('button', { type: 'submit', form: 'scheduled-form', class: 'cai-button cai-button--dark' }, schedule ? m.schedule_save() : m.schedule_new());
    footer.append(cancel, save);
    // Failed validations do not consume a key. An uncertain committed request must never become a duplicate after editing.
    const createKey = crypto.randomUUID();
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (save.disabled || !form.reportValidity()) return;
      const definition: ScheduleDefinition = { title: title.value, description: editor.getMarkdown(), priority: priority.value as ScheduleDefinition['priority'], taskType: taskType.value as ScheduleDefinition['taskType'],
        workflow: workflow.value, leadAgentId: leadPicker.selected()[0] ?? null, reviewerAgentIds: reviewerPicker.selected(), recurrenceAmount: Number(amount.value), recurrenceInterval: interval.value as ScheduleDefinition['recurrenceInterval'],
        startsAt: schedule && start.value === localInput(schedule.startsAt) ? schedule.startsAt : new Date(start.value).toISOString(), deadlineAmount: Number(deadline.value), deadlineUnit: deadlineUnit.value as ScheduleDefinition['deadlineUnit'], active: active.checked };
      save.disabled = true; error.hidden = true;
      try {
        if (schedule) await this.client.updateScheduledTask(projectId, schedule.id, { ...definition, expectedVersion: schedule.version });
        else await this.client.createScheduledTask(projectId, definition, createKey);
        if (this.dialog === dialog) { this.closeDialog(); this.message(m.schedule_saved()); await this.show(projectId); }
      } catch (reason) { error.textContent = reason instanceof Error ? reason.message : m.schedule_failed(); error.hidden = false; }
      finally { save.disabled = false; }
    });
    title.focus();
  }

  private async history(schedule: ScheduledTask): Promise<void> {
    const { dialog, body } = this.openDialog(m.schedule_history({ title: schedule.title }));
    body.append(h('p', { role: 'status' }, m.schedule_loading()));
    try {
      const runs = await this.client.scheduledTaskHistory(schedule.projectId, schedule.id);
      if (this.dialog !== dialog) return;
      body.replaceChildren();
      if (!runs.length) { body.append(h('p', {}, m.schedule_history_empty())); return; }
      const rows = runs.map(run => {
        const link = button(run.title, 'bx-task', 'scheduled-task-link');
        link.addEventListener('click', () => { this.closeDialog(); this.openItem(run.workItemId); });
        return h('tr', {}, h('td', {}, link), h('td', {}, formatDate(run.createdAt)), h('td', {}, formatDate(run.dueAt)));
      });
      body.append(h('div', { class: 'scheduled-table-wrap' }, h('table', { class: 'scheduled-table' }, h('thead', {}, h('tr', {},
        h('th', { scope: 'col' }, m.schedule_name()), h('th', { scope: 'col' }, m.schedule_last()), h('th', { scope: 'col' }, m.schedule_deadline()))), h('tbody', {}, ...rows))));
      if (runs.length === 100) body.append(h('p', { class: 'scheduled-help' }, m.schedule_history_limit()));
    } catch (error) { if (this.dialog === dialog) body.replaceChildren(h('p', { role: 'alert' }, error instanceof Error ? error.message : m.schedule_failed())); }
  }
  private message(text: string): void { this.notice.classList.remove('scheduled-error'); this.notice.textContent = text; this.notice.hidden = false; }
  private error(error: unknown): void { this.message(error instanceof Error ? error.message : m.schedule_failed()); this.notice.classList.add('scheduled-error'); }
}
