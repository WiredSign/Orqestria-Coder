/**
 * "Carry the project through" on the project lead panel (lead page and Roadmap): the owner starts one project
 * run with an end time, an allowance and the paid services it may use, then follows its progress. The server
 * owns every rule (projectRun.ts); this only shows the run and sends the owner's choices.
 */
import { getLocale, m } from '@orqestria/i18n';
import type { OrqestriaClient, ProjectLeadView, ProjectRunView } from '../src/client/api';
import { h } from '../src/dom';

const DEFAULT_BUDGET = 200;

/** The next 07:00 local time after `from`. */
export function nextMorning(from: Date): Date {
  const at = new Date(from);
  at.setHours(7, 0, 0, 0);
  if (at.getTime() <= from.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/** `yyyy-MM-ddTHH:mm` in local time, the value a datetime-local field takes. */
function localValue(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

const REASON = {
  done: () => m.project_lead_run_reason_done(),
  deadline: () => m.project_lead_run_reason_deadline(),
  budget: () => m.project_lead_run_reason_budget(),
  person: () => m.project_lead_run_reason_person(),
  failed: () => m.project_lead_run_reason_failed(),
};

export async function renderProjectRun(root: HTMLElement, options: { client: OrqestriaClient; projectId: string; lead: ProjectLeadView }): Promise<void> {
  const { client, projectId, lead } = options;
  if (typeof client.projectRun !== 'function') return;
  root.classList.add('project-run');
  let view: ProjectRunView;
  try { view = await client.projectRun(projectId); } catch { root.replaceChildren(); return; }
  const date = (value: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const head = h('h3', {}, m.project_lead_run_title());
  const { run, progress } = view;
  const counts = { verified: String(progress?.verified ?? 0), total: String(progress?.total ?? 0) };

  if (run?.status === 'active') {
    const stop = h('button', { type: 'button', class: 'cai-button cai-button--small', 'data-action': 'stop-project-run' }, m.project_lead_run_stop());
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      try { await client.stopProjectRun(projectId); await renderProjectRun(root, options); }
      catch (reason) { stop.disabled = false; error.textContent = reason instanceof Error ? reason.message : String(reason); }
    });
    const withoutCriteria = progress?.withoutCriteria.length ? [h('p', { class: 'project-lead__hint' }, m.project_lead_run_without_criteria({ count: String(progress.withoutCriteria.length) }))] : [];
    const ownerOnly = progress?.ownerOnly.total ? [h('p', { class: 'project-lead__hint' }, m.project_lead_run_owner_only({ count: String(progress.ownerOnly.total - progress.ownerOnly.confirmed) }))] : [];
    root.replaceChildren(head,
      h('p', { 'data-run-status': '' }, m.project_lead_run_active({ deadline: date(run.deadline), ...counts, spent: String(run.spent), budget: String(run.budget) })),
      ...withoutCriteria, ...ownerOnly, error, stop);
    return;
  }

  const last = run?.stoppedReason ? h('p', { class: 'project-lead__hint', 'data-run-status': '' }, m.project_lead_run_finished({ date: date(run.stoppedAt ?? run.deadline), reason: REASON[run.stoppedReason](), ...counts })) : null;
  if (!lead.configured || !lead.available || lead.policy.autonomy === 'approval') {
    root.replaceChildren(...(last ? [head, last] : []));
    return;
  }
  const open = h('button', { type: 'button', class: 'cai-button cai-button--small', 'data-action': 'open-project-run' }, m.project_lead_run_open());
  open.addEventListener('click', () => { void form(); });
  root.replaceChildren(head, h('p', { class: 'project-lead__hint' }, m.project_lead_run_hint()), ...(last ? [last] : []), open);

  async function form(): Promise<void> {
    const assigned = await client.mcp(projectId).then((found) => [...new Set(found.assignments.map((row) => row.serverName))]).catch(() => [] as string[]);
    const deadline = h('input', { type: 'datetime-local', 'data-run-deadline': '', value: localValue(nextMorning(new Date())) }) as HTMLInputElement;
    const budget = h('input', { type: 'number', min: '1', step: '1', 'data-run-budget': '', value: String(DEFAULT_BUDGET) }) as HTMLInputElement;
    const rows = assigned.map((server) => {
      const box = h('input', { type: 'checkbox', 'data-run-paid': '', value: server }) as HTMLInputElement;
      const cap = h('input', { type: 'number', min: '1', step: '1', 'data-run-cap': server, 'aria-label': m.project_lead_run_cap({ server }) }) as HTMLInputElement;
      return { server, box, cap, element: h('div', { class: 'project-run__paid' }, h('label', {}, box, ' ', server), cap) };
    });
    const start = h('button', { type: 'button', class: 'cai-button cai-button--dark cai-button--small', 'data-action': 'start-project-run' }, m.project_lead_run_start());
    const cancel = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.project_lead_run_cancel());
    cancel.addEventListener('click', () => { void renderProjectRun(root, options); });
    start.addEventListener('click', async () => {
      start.disabled = true;
      error.textContent = '';
      const paid = rows.filter((row) => row.box.checked);
      const paidCaps = Object.fromEntries(paid.flatMap((row) => Number(row.cap.value) > 0 ? [[row.server, Math.floor(Number(row.cap.value))]] : []));
      try {
        await client.startProjectRun(projectId, { budget: Math.floor(Number(budget.value)), deadline: new Date(deadline.value).toISOString(), paidServers: paid.map((row) => row.server), paidCaps });
        await renderProjectRun(root, options);
      } catch (reason) {
        start.disabled = false;
        error.textContent = m.project_lead_run_failed({ error: reason instanceof Error ? reason.message : String(reason) });
      }
    });
    root.replaceChildren(head,
      h('p', { class: 'project-lead__hint' }, m.project_lead_run_hint()),
      h('p', { class: 'project-lead__notice' }, m.project_lead_run_never()),
      h('label', { class: 'cai-field' }, m.project_lead_run_deadline(), deadline),
      h('label', { class: 'cai-field' }, m.project_lead_run_budget(), budget),
      h('fieldset', { class: 'project-run__services' }, h('legend', {}, m.project_lead_run_paid()),
        ...(rows.length ? rows.map((row) => row.element) : [h('p', { class: 'project-lead__hint' }, m.project_lead_run_paid_none())])),
      error, h('div', { class: 'project-lead__actions' }, start, cancel));
  }
}
