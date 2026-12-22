/** The same read-only, agent-specific capability snapshot in conversations and work items. */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ProviderId } from '../src/client/api';
import type { AgentToolInventory } from '../src/client/agentHosting';
import { h } from '../src/dom';
import { isPublishRoute, publishSetupHref } from '../src/publishLinks';
import { providerName } from './publish/texts';
import { sshOperationLabel } from './publish/sshPermissions';
import '../src/agentTools.css';

export interface AgentToolsOptions {
  client: OrqestriaClient; projectId: string; agentId: string | null; context: 'chat' | 'task';
  agents: Array<{ id: string; name: string }>;
  cortexProvider?: ProviderId;
  onClose?: () => void;
}
let nextId = 0;
const operationName = (operation: string): string => {
  if (operation === 'publish') return m.publish_ssh_op_publish();
  if (operation === 'rollback') return m.publish_ssh_op_rollback();
  if (operation === 'overwrite') return m.publish_files_op_overwrite();
  if (operation === 'createResources') return m.pub_do_op_create();
  if (operation === 'databaseChanges') return m.pub_do_op_database();
  return sshOperationLabel(operation);
};
const permissionName = (permission: string): string => permission === 'allow' ? m.pub_agent_tools_allow() : permission === 'ask' ? m.pub_agent_tools_ask() : m.pub_agent_tools_deny();
const HOSTING_TOOLS: Record<string, () => string> = {
  list_publish_tools: m.pub_agent_tool_list, get_publish_setup: m.pub_agent_tool_setup,
  get_publish_request: m.pub_agent_tool_request, propose_publish_setup: m.pub_agent_tool_propose,
  plan_publish_operation: m.pub_agent_tool_plan, start_publish_plan: m.pub_agent_tool_start,
  read_publish_run: m.pub_agent_tool_result, propose_mcp_connection: m.pub_agent_tool_mcp_propose,
  get_mcp_connection_request: m.pub_agent_tool_mcp_read,
};

export class AgentToolsDialog {
  private readonly el: HTMLDialogElement;
  private readonly content = h('div', { class: 'agent-tools__content' });
  private readonly refresh = h('button', { type: 'button', class: 'cai-button', 'data-refresh': true }, m.pub_agent_tools_refresh());
  private readonly select: HTMLSelectElement;
  private readonly opener = document.activeElement;
  private agentId: string | null;
  private generation = 0;
  private busy = false;
  private active = false;

  constructor(private readonly d: AgentToolsOptions) {
    this.agentId = d.agentId;
    const id = `agent-tools-${++nextId}`;
    const close = h('button', { type: 'button', class: 'cai-button' }, m.common_close());
    close.addEventListener('click', () => this.close());
    this.select = h('select', { id: `${id}-agent`, class: 'cai-input' },
      h('option', { value: '' }, m.pub_agent_tools_choose_agent()),
      ...d.agents.map((agent) => h('option', { value: agent.id }, agent.name)));
    this.select.value = this.agentId ?? '';
    this.select.addEventListener('change', () => {
      this.agentId = this.select.value || null;
      this.generation++; this.busy = false;
      void this.load();
    });
    this.refresh.addEventListener('click', () => void this.load());
    this.el = h('dialog', { class: 'agent-tools', 'aria-labelledby': `${id}-title` },
      h('header', { class: 'agent-tools__header' }, h('h2', { id: `${id}-title` }, m.pub_agent_tools_title()), close),
      h('p', { class: 'agent-tools__intro' }, m.pub_agent_tools_body()),
      h('div', { class: 'agent-tools__picker' }, h('label', { for: this.select.id }, m.pub_agent_tools_agent()), this.select, this.refresh),
      this.content,
      h('footer', { class: 'agent-tools__footer' }, this.link('#/integrations', m.pub_agent_tools_manage()), this.link('#/publish', m.pub_agent_tools_setup())));
    this.el.addEventListener('cancel', (event) => { event.preventDefault(); this.close(); });
    this.el.addEventListener('close', () => this.close());
  }

  show(): void {
    if (this.active) return;
    this.active = true; document.body.append(this.el); this.el.showModal(); void this.load();
  }
  close(): void {
    if (!this.active) return;
    this.active = false; this.generation++;
    this.el.close(); this.el.remove();
    if (this.opener instanceof HTMLElement && this.opener.isConnected) this.opener.focus({ preventScroll: true });
    this.d.onClose?.();
  }
  private link(url: string, label: string): HTMLAnchorElement {
    const link = h('a', { href: url, class: 'cai-button' }, label);
    link.addEventListener('click', () => this.close());
    return link;
  }
  private async load(): Promise<void> {
    if (!this.active || this.busy) return;
    const agentId = this.agentId;
    if (!agentId) {
      this.refresh.disabled = true;
      this.content.replaceChildren(h('p', {}, m.pub_agent_tools_no_agent())); return;
    }
    const generation = ++this.generation;
    const current = () => this.active && generation === this.generation && agentId === this.agentId;
    this.busy = true; this.refresh.disabled = true;
    this.content.replaceChildren(h('p', { role: 'status' }, m.pub_agent_tools_loading()));
    try {
      const view = agentId === 'cortex' && this.d.cortexProvider
        ? await this.d.client.agentTools(this.d.projectId, agentId, this.d.context, this.d.cortexProvider)
        : await this.d.client.agentTools(this.d.projectId, agentId, this.d.context);
      if (!current()) return;
      if (view.projectId !== this.d.projectId || view.agent.id !== agentId) throw new Error('inventory_context_changed');
      this.render(view);
    } catch (error) {
      if (current()) this.content.replaceChildren(h('p', { class: 'cai-error', role: 'alert' }, error instanceof ApiError ? error.message : m.pub_agent_tools_failed()));
    } finally {
      if (current()) { this.busy = false; this.refresh.disabled = false; }
    }
  }
  private render(view: AgentToolInventory): void {
    const hosting = h('section', {}, h('h3', {}, m.pub_agent_tools_hosting()));
    const actions = view.hosting.tools.filter(tool => Object.hasOwn(HOSTING_TOOLS, tool));
    if (!view.hosting.targets.length) hosting.append(h('p', {}, m.pub_agent_tools_no_targets()));
    for (const target of view.hosting.targets) {
      const permissions = h('dl', { class: 'agent-tools__permissions' });
      for (const operation of target.operations) permissions.append(h('dt', {}, operationName(operation.operation)), h('dd', {}, permissionName(operation.permission)));
      const next = target.setupUrl === publishSetupHref(target.environment, target.component) && isPublishRoute(target.setupUrl) ? target.setupUrl : null;
      hosting.append(h('article', { class: 'agent-tools__card' },
        h('h4', {}, providerName(target.provider)),
        h('p', { class: 'agent-tools__muted' }, `${target.environment === 'live' ? m.publish_env_live() : m.publish_env_test()} · ${target.component}`),
        h('p', {}, target.ready ? m.pub_agent_tools_ready() : m.pub_agent_tools_not_ready()),
        permissions,
        next ? this.link(next, m.pub_agent_tools_setup()) : null));
    }
    const supported = view.hosting.providers.filter((provider) => provider.supported);
    if (supported.length) hosting.append(h('p', { class: 'agent-tools__muted' }, m.pub_agent_tools_supported()), h('ul', { class: 'agent-tools__providers' }, ...supported.map(({ provider }) => h('li', {}, providerName(provider)))));
    if (actions.length) hosting.append(h('details', { class: 'agent-tools__details' }, h('summary', {}, m.pub_agent_tools_hosting_actions()),
      h('ul', { class: 'agent-tools__providers' }, ...actions.map(tool => h('li', {}, HOSTING_TOOLS[tool]!())))));
    if (view.hosting.tools.length) hosting.append(h('details', { class: 'agent-tools__details' }, h('summary', {}, m.pub_agent_tools_technical()),
      h('ul', { class: 'agent-tools__names' }, ...view.hosting.tools.map(tool => h('li', {}, h('code', {}, tool))))));
    const external = h('section', {}, h('h3', {}, m.pub_agent_tools_external()));
    if (!view.integrations.length) external.append(h('p', {}, m.pub_agent_tools_none()));
    for (const connection of view.integrations) {
      external.append(h('article', { class: 'agent-tools__card' }, h('h4', {}, connection.name),
        h('p', {}, connection.available ? m.pub_agent_tools_available() : m.pub_agent_tools_unavailable()),
        h('p', { class: 'agent-tools__muted' }, connection.mode === 'read_only' ? m.pub_agent_tools_read_only() : connection.mode === 'all' ? m.pub_agent_tools_all() : m.pub_agent_tools_chosen()),
        connection.tools?.length ? h('ul', { class: 'agent-tools__names' }, ...connection.tools.map((tool) => h('li', {}, h('code', {}, tool)))) : null));
    }
    this.content.replaceChildren(hosting, external);
  }
}
