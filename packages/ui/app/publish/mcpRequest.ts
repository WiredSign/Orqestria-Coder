/** Agent proposals only prefill the existing owner-controlled installer. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ProviderId } from '../../src/client/api';
import type { McpSetupRequest } from '../../src/client/agentHosting';
import { h } from '../../src/dom';
import { openAddDialog } from '../mcpInstall';
import '../../src/agentTools.css';

interface Deps { client: OrqestriaClient; go: (hash: string) => void }
const CLIS: ProviderId[] = ['claude-code', 'codex', 'antigravity'];
export class McpSetupRequestView {
  readonly el = h('section', { class: 'pub-panel pub-agent-request' });
  private generation = 0;
  private active = false;
  private busy = false;
  private installer: HTMLDialogElement | null = null;
  constructor(private readonly d: Deps) {}
  hide(): void { this.active = false; this.generation++; this.busy = false; this.installer?.close(); this.installer = null; }
  async show(projectId: string, requestId: string): Promise<void> {
    this.hide(); this.active = true; const generation = this.generation;
    this.el.replaceChildren(h('p', { role: 'status' }, m.pub_agent_request_loading()));
    try {
      const view = await this.d.client.mcpSetupRequest(projectId, requestId);
      if (!this.active || generation !== this.generation) return;
      if (view.projectId !== projectId || view.id !== requestId || view.status !== 'pending' || !this.unexpired(view)) {
        this.el.replaceChildren(h('p', { role: 'alert', class: 'pub-problem' }, m.pub_agent_request_unavailable()), this.back()); return;
      }
      this.render(view);
    } catch (error) {
      if (!this.active || generation !== this.generation) return;
      const retry = h('button', { type: 'button', class: 'cai-button' }, m.common_retry());
      retry.addEventListener('click', () => void this.show(projectId, requestId));
      this.el.replaceChildren(h('p', { role: 'alert', class: 'pub-problem' }, error instanceof ApiError ? error.message : m.pub_agent_request_failed()), retry, this.back());
    }
  }
  private unexpired(view: McpSetupRequest): boolean { return Number.isFinite(Date.parse(view.expiresAt)) && Date.parse(view.expiresAt) > Date.now(); }
  private back(): HTMLButtonElement {
    const back = h('button', { type: 'button', class: 'cai-button' }, m.pub_agent_tools_manage());
    back.addEventListener('click', () => this.d.go('#/integrations')); return back;
  }
  private render(view: McpSetupRequest): void {
    const heading = h('h2', { tabindex: '-1' }, m.pub_agent_request_integration_title());
    const open = h('button', { type: 'button', class: 'cai-button cai-button--primary' }, m.pub_agent_request_integration_continue());
    const alert = h('p', { role: 'alert', class: 'pub-problem' });
    open.addEventListener('click', () => void this.open(view, open, alert));
    const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(view.expiresAt));
    this.el.replaceChildren(heading, h('p', {}, m.pub_agent_request_integration_body()),
      h('dl', { class: 'pub-agent-request__fields' }, h('dt', {}, m.pub_agent_request_tool_name()), h('dd', {}, view.spec.name), h('dt', {}, m.pub_agent_request_tool_address()), h('dd', {}, view.spec.url)),
      h('p', {}, m.pub_agent_request_expires({ time })), h('p', {}, m.pub_agent_request_integration_scope()), alert,
      h('div', { class: 'pub-agent-request__actions' }, open, this.back()));
    heading.focus({ preventScroll: true });
  }
  private async open(view: McpSetupRequest, button: HTMLButtonElement, alert: HTMLElement): Promise<void> {
    if (!this.active || this.busy || this.installer) return;
    if (!this.unexpired(view)) { button.disabled = true; alert.textContent = m.pub_agent_request_expired_now(); return; }
    this.busy = true; button.disabled = true; const generation = this.generation;
    try {
      const { snapshots } = await this.d.client.mcp(view.projectId);
      if (!this.active || generation !== this.generation) return;
      const unavailable: Partial<Record<ProviderId, 'not_installed' | 'not_signed_in' | 'check_failed'>> = {};
      for (const provider of CLIS) if (snapshots[provider].cli !== 'ok') unavailable[provider] = snapshots[provider].cli;
      this.installer = openAddDialog({ client: this.d.client, projectId: view.projectId, preselect: view.provider,
        providersOk: CLIS.filter((provider) => snapshots[provider].cli === 'ok'), unavailable,
        initialSpec: { name: view.spec.name, url: view.spec.url },
        onDone: () => { this.installer = null; if (this.active && generation === this.generation) button.disabled = false; } });
    } catch (error) {
      if (this.active && generation === this.generation) { alert.textContent = error instanceof ApiError ? error.message : m.pub_agent_request_failed(); button.disabled = false; }
    } finally { if (this.active && generation === this.generation) this.busy = false; }
  }
}
