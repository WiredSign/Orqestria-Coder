/**
 * What an agent gets besides its persona, in the agent editor: skills picked before the agent
 * exists (a new or proposed agent; an existing one changes its rules in the Skills tab at once), and
 * the project's MCP servers of the agent's CLI with what each is for. MCP servers are given per
 * project (mcp_assignments), so the tab works on the project that is open, and its changes are saved
 * with the agent.
 */
import { m } from '@orqestria/i18n';
import type { AgentInput, McpAssignment, McpServerRow, McpStatus, OrqestriaClient, SkillInfo } from '../src/client/api';
import { h, icon } from '../src/dom';
import { PROVIDER_LABEL } from './modelPicker';

type Provider = AgentInput['provider'];

export interface SkillChoice {
  skillId: string;
  mode: 'mandatory' | 'dynamic';
}

export interface McpChoice {
  serverName: string;
  instruction: string;
}

const modeLabel = (mode: SkillChoice['mode']) => (mode === 'mandatory' ? m.team_mode_mandatory() : m.team_mode_dynamic());

/** Skills for an agent that does not exist yet: a list the editor hands over when it creates the agent. */
export function createSkillPicker(load: () => Promise<SkillInfo[]>, initial: SkillChoice[]): { el: HTMLElement; value(): SkillChoice[] } {
  let catalog: SkillInfo[] = [];
  let chosen = [...initial];
  const list = h('ul', { class: 'agent-skills__list' });
  const skillSel = h('select', { name: 'skill', 'aria-label': m.team_skill() });
  const modeSel = h('select', { name: 'mode', 'aria-label': m.team_mode() },
    ...(['dynamic', 'mandatory'] as const).map((mode) => h('option', { value: mode }, modeLabel(mode))));
  const add = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-plus'), m.common_add());
  const form = h('div', { class: 'agent-skills__add' }, skillSel, modeSel, add);
  const el = h('div', { class: 'agent-skills' }, h('p', { class: 'cai-field__hint' }, m.team_skills_new_hint()), list, form);

  const render = () => {
    const name = (id: string) => catalog.find((s) => s.id === id)?.name ?? id;
    list.replaceChildren(...(chosen.length ? chosen.map((choice) => {
      const mode = h('select', { 'aria-label': m.team_mode() }, ...(['dynamic', 'mandatory'] as const).map((value) => h('option', { value, selected: value === choice.mode }, modeLabel(value))));
      mode.addEventListener('change', () => {
        choice.mode = mode.value as SkillChoice['mode'];
      });
      const remove = h('button', { type: 'button', class: 'agent-skills__remove', 'aria-label': m.team_skill_remove({ name: name(choice.skillId) }) }, icon('bx-x'));
      remove.addEventListener('click', () => {
        chosen = chosen.filter((c) => c !== choice);
        render();
      });
      return h('li', { class: 'agent-skills__row' }, h('span', { class: 'agent-skills__name' }, name(choice.skillId)), mode, remove);
    }) : [h('li', { class: 'agent-skills__empty' }, m.team_skills_none())]));
    const free = catalog.filter((s) => s.usable && !chosen.some((c) => c.skillId === s.id));
    skillSel.replaceChildren(...free.map((s) => h('option', { value: s.id }, s.name)));
    form.hidden = !free.length;
  };
  add.addEventListener('click', () => {
    if (!skillSel.value) return;
    chosen = [...chosen, { skillId: skillSel.value, mode: modeSel.value as SkillChoice['mode'] }];
    render();
  });
  render();
  void load().then((skills) => {
    catalog = skills;
    // Proposed skills that are no longer usable are dropped rather than handed over and refused.
    chosen = chosen.filter((c) => catalog.some((s) => s.id === c.skillId && s.usable));
    render();
  }).catch(() => undefined);
  return { el, value: () => chosen.map((c) => ({ ...c })) };
}

/** What a server's status says (the Integrations page's words). */
const MCP_STATUS: Partial<Record<McpStatus, () => string>> = {
  connected: m.integrations_status_connected,
  needs_sign_in: m.integrations_mcp_status_needs_sign_in,
  failed: m.integrations_mcp_status_failed,
  not_configured: m.integrations_mcp_status_not_configured,
  on: m.common_on,
  on_signed_in: m.integrations_mcp_status_on_signed_in,
  off: m.common_off,
};
const RUNNABLE: readonly McpStatus[] = ['connected', 'on', 'on_signed_in'];

/** The runtime's own rule for an assignment (mcp.ts assignable): a run must be able to load the server. */
function canAssign(server: McpServerRow, provider: Provider): boolean {
  if (!RUNNABLE.includes(server.status) || server.inProject === 'off') return false;
  return provider !== 'claude-code' || (server.kind === 'own' && Boolean(server.scope));
}

interface McpState {
  on: boolean;
  instruction: string;
  /** The assignment the agent has; its instruction as saved. */
  saved?: McpAssignment;
}

export interface McpPicker {
  el: HTMLElement;
  setProvider(provider: Provider): void;
  /** The servers ticked for the agent's CLI now. */
  value(): McpChoice[];
  /** A message when a ticked server says nothing about what it is for. */
  problem(): string | null;
  /** Gives, changes and takes away servers of the current CLI for the agent, as ticked. */
  save(agentId: string): Promise<void>;
}

export function createMcpPicker(options: {
  client: OrqestriaClient;
  projectId: string | null;
  provider: Provider;
  /** An existing agent: its servers in the project start ticked. */
  agentId: string | null;
  /** A proposed agent: the servers Cortex chose for its CLI. */
  initial?: McpChoice[];
}): McpPicker {
  const { client, projectId, agentId } = options;
  let provider = options.provider;
  let snapshots: Partial<Record<Provider, { servers: McpServerRow[]; checkedAt: string | null }>> = {};
  /** Ticks per CLI and server, kept when the person switches CLI and back. */
  const state = new Map<Provider, Map<string, McpState>>();
  const of = (cli: Provider) => {
    if (!state.has(cli)) state.set(cli, new Map());
    return state.get(cli)!;
  };
  for (const choice of options.initial ?? []) of(provider).set(choice.serverName, { on: true, instruction: choice.instruction });

  const body = h('div', { class: 'agent-mcp__body' }, h('p', { class: 'dash-muted' }, m.common_loading()));
  const desc = h('p', { class: 'agent-section__desc' });
  const el = h('div', { class: 'agent-mcp' }, desc, body);

  const render = () => {
    const cli = PROVIDER_LABEL[provider] ?? provider;
    desc.textContent = m.team_mcp_desc({ cli });
    if (!projectId) {
      body.replaceChildren(h('p', { class: 'dash-muted' }, m.team_mcp_no_project()));
      return;
    }
    const snapshot = snapshots[provider];
    if (!snapshot?.checkedAt) {
      const list = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-refresh'), m.team_mcp_list_now());
      list.addEventListener('click', async () => {
        list.disabled = true;
        try {
          const fresh = await client.refreshMcp(projectId, provider);
          snapshots = { ...snapshots, [provider]: fresh };
        } catch {
          // The message below stays; the Integrations page shows why a listing failed.
        }
        render();
      });
      body.replaceChildren(h('p', { class: 'dash-muted' }, m.team_mcp_not_listed({ cli })), list);
      return;
    }
    if (!snapshot.servers.length) {
      body.replaceChildren(h('p', { class: 'dash-muted' }, m.team_mcp_empty({ cli })));
      return;
    }
    const ticks = of(provider);
    body.replaceChildren(...snapshot.servers.map((server) => {
      const current = ticks.get(server.name) ?? { on: false, instruction: '' };
      ticks.set(server.name, current);
      const allowed = canAssign(server, provider);
      const box = h('input', { type: 'checkbox', checked: current.on && allowed, disabled: !allowed, 'aria-label': m.team_mcp_use({ name: server.name }) });
      const instruction = h('textarea', { rows: 2, maxlength: 2000, placeholder: m.team_mcp_instruction_placeholder(), 'aria-label': m.team_mcp_instruction_label({ name: server.name }), hidden: !(current.on && allowed) });
      instruction.value = current.instruction;
      box.addEventListener('change', () => {
        current.on = box.checked;
        instruction.hidden = !box.checked;
        if (box.checked) instruction.focus();
      });
      instruction.addEventListener('input', () => {
        current.instruction = instruction.value;
      });
      const status = MCP_STATUS[server.status]?.() ?? m.integrations_mcp_status_unknown();
      return h('div', { class: `agent-mcp__row${allowed ? '' : ' is-unavailable'}` },
        h('label', { class: 'agent-mcp__head' }, box, h('strong', {}, server.name), h('span', { class: `kb-pill kb-pill--${RUNNABLE.includes(server.status) ? 'green' : 'gray'}` }, status)),
        instruction);
    }));
  };

  render();
  if (projectId) {
    void client.mcp(projectId).then(({ snapshots: found, assignments }) => {
      snapshots = found;
      for (const assignment of assignments.filter((a) => a.agentId === agentId)) {
        const ticks = of(assignment.provider as Provider);
        ticks.set(assignment.serverName, { on: true, instruction: assignment.instruction, saved: assignment });
      }
      render();
    }).catch((error: unknown) => body.replaceChildren(h('p', { class: 'cai-error' }, error instanceof Error ? error.message : String(error))));
  }

  const ticked = () => [...of(provider)].filter(([, s]) => s.on);
  return {
    el,
    setProvider(next) {
      provider = next;
      render();
    },
    value: () => ticked().map(([serverName, s]) => ({ serverName, instruction: s.instruction.trim() })),
    problem() {
      const missing = ticked().find(([, s]) => !s.instruction.trim());
      return missing ? m.team_mcp_instruction_required({ name: missing[0] }) : null;
    },
    async save(id) {
      if (!projectId) return;
      for (const [serverName, s] of of(provider)) {
        const instruction = s.instruction.trim();
        if (s.on && !s.saved) s.saved = await client.assignMcp(projectId, { provider, serverName, agentId: id, instruction });
        else if (s.on && s.saved && s.saved.instruction !== instruction) s.saved = await client.updateMcpAssignment(projectId, s.saved.id, instruction);
        else if (!s.on && s.saved) {
          await client.removeMcpAssignment(projectId, s.saved.id);
          delete s.saved;
        }
      }
    },
  };
}
