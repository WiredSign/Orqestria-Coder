/** Project-only remedies for a blocked SSH publish plan; none starts a server operation. */
import { m } from '@orqestria/i18n';
import { h } from '../../src/dom';
import type { QuestionContext } from './questions';
import { noticeText } from './texts';
import type { DeploymentPlan, Environment } from './types';

const FIXABLE = new Set(['ssh_dockerfile_missing', 'ssh_port_required']);

export function sshPlanFixPrompt(plan: DeploymentPlan, code: string, environment: Environment): string {
  const blocker = plan.blockers.find(item => item.code === code);
  return m.publish_ssh_plan_fix_prompt({ problem: noticeText(code, blocker?.params ?? {}), returnPath: `#/publish/setup/${environment}` });
}

export function renderSshPlanRecovery(ctx: QuestionContext, plan: DeploymentPlan): HTMLElement | null {
  if (!plan.blockers.some(item => FIXABLE.has(item.code))) return null;
  const state = (ctx.memo.sshRecovery ??= { port: '' }) as { port: string; busy?: boolean; error?: string };
  const root = h('section', { class: 'pub-ssh-guide', 'aria-label': m.publish_ssh_project_recovery(), 'aria-busy': state.busy ? 'true' : 'false' },
    h('h3', {}, m.publish_ssh_project_recovery()), h('p', { class: 'pub-ssh-note' }, m.publish_ssh_after_fix()));
  const work = async (fn: () => Promise<void>): Promise<void> => {
    if (state.busy) return;
    state.busy = true; state.error = undefined; ctx.redraw();
    try { await fn(); } catch (error) { if (ctx.live()) state.error = error instanceof Error ? error.message : m.publish_ssh_request_failed(); }
    finally { state.busy = false; ctx.redraw(); }
  };
  if (state.error) root.append(h('p', { class: 'pub-problem', role: 'alert' }, state.error));
  if (plan.blockers.some(item => item.code === 'ssh_port_required')) {
    const port = h('input', { id: 'publish-ssh-app-port', class: 'pub-input', type: 'number', inputmode: 'numeric', min: '1', max: '65535', step: '1', 'aria-describedby': 'publish-ssh-app-port-help', disabled: state.busy });
    port.value = state.port;
    port.addEventListener('input', () => { state.port = port.value; });
    const save = h('button', { type: 'button', class: 'pub-btn', disabled: state.busy }, m.publish_ssh_app_port_save());
    save.addEventListener('click', () => {
      const text = state.port.trim();
      const value = text === '' ? null : Number(text);
      if (value !== null && (!/^\d+$/.test(text) || !Number.isInteger(value) || value < 1 || value > 65535)) { state.error = m.publish_ssh_app_port_invalid(); ctx.redraw(); return; }
      void work(async () => {
        await ctx.client.publishSshAction(ctx.view.targetId, { action: 'save_app_port', port: value });
        if (ctx.live()) await ctx.renewPlan();
      });
    });
    root.append(h('label', { for: port.id }, m.publish_ssh_app_port()), port,
      h('p', { id: 'publish-ssh-app-port-help', class: 'pub-ssh-note' }, m.publish_ssh_app_port_hint()), save);
  }
  const check = h('button', { type: 'button', class: 'pub-btn', disabled: state.busy }, m.publish_ssh_recheck_project());
  check.addEventListener('click', () => void work(async () => {
    await ctx.client.startPublishAnalysis(ctx.projectId);
    if (ctx.live()) await ctx.renewPlan();
  }));
  root.append(check);
  return root;
}
