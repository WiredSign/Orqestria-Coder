/** Owner-controlled inbound connections; outgoing project MCP integrations live separately. */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { h } from '../src/dom';
import { errorMessage } from './mcpClis';

export async function renderExternalAgents(root: HTMLElement, client: OrqestriaClient): Promise<void> {
  const [initial, projects] = await Promise.all([client.externalAccess(), client.projects()]);
  let view = initial;
  let token: string | null = null;
  let busy = false;
  const endpoint = new URL('/api/external/mcp', client.baseUrl || location.origin).href;
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const live = h('p', { 'aria-live': 'polite', class: 'dash-muted' });
  const code = (label: string, value: string) => {
    const copy = h('button', { type: 'button', class: 'cai-button', 'aria-label': `${m.external_copy()} · ${label}` }, m.external_copy()); // i18n-ignore: joins translated labels
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(value).then(() => { live.textContent = m.external_copied(); }, err => { error.textContent = errorMessage(err); });
    });
    return h('section', { class: 'external-code' }, h('h3', {}, label), h('pre', {}, h('code', {}, value)), copy);
  };
  let scope: 'all' | 'selected' = initial.enabled && !initial.allProjects ? 'selected' : 'all';
  const render = () => {
    const picks = projects.map(project => ({ id: project.id, input: h('input', { type: 'checkbox', value: project.id, checked: view.projectIds.includes(project.id) }), name: project.name }));
    const register = h('input', { type: 'checkbox', checked: view.allowNewProjects });
    const radio = (value: typeof scope) => h('input', { type: 'radio', name: 'external-scope', value, checked: scope === value });
    const all = radio('all'), selected = radio('selected');
    const count = h('span', { class: 'dash-muted' });
    const empty = h('p', { class: 'dash-muted', role: 'status' });
    const list = h('div', { class: 'external-projects' }, ...picks.map(p => h('label', { class: 'external-choice' }, p.input, p.name)));
    const issue = h('button', { type: 'button', class: 'cai-button cai-button--dark', disabled: busy }, view.enabled ? m.external_rotate() : m.external_issue());
    const revoke = h('button', { type: 'button', class: 'cai-button', disabled: busy || !view.enabled }, m.external_revoke());
    const perform = async (action: () => Promise<void>) => {
      if (busy) return;
      busy = true; issue.disabled = true; revoke.disabled = true; error.textContent = ''; live.textContent = '';
      try { await action(); busy = false; render(); } catch (err) { error.textContent = errorMessage(err); }
      finally { busy = false; revoke.disabled = !view.enabled; sync(); }
    };
    issue.addEventListener('click', () => { void perform(async () => {
      const allProjects = scope === 'all';
      const result = await client.issueExternalAccess({ projectIds: allProjects ? [] : picks.filter(p => p.input.checked).map(p => p.id), allProjects, allowNewProjects: register.checked });
      token = result.token; view = result;
    }); });
    const sync = () => {
      scope = selected.checked ? 'selected' : 'all';
      list.hidden = scope === 'all';
      const chosen = picks.filter(p => p.input.checked).length;
      count.textContent = scope === 'selected' ? m.external_scope_count({ count: chosen }) : '';
      const blocked = scope === 'selected' && chosen === 0 && !register.checked;
      empty.textContent = blocked ? m.external_scope_empty() : '';
      issue.disabled = busy || blocked;
    };
    for (const input of [all, selected, register, ...picks.map(p => p.input)]) input.addEventListener('change', sync);
    revoke.addEventListener('click', () => { void perform(async () => { view = await client.revokeExternalAccess(); token = null; }); });
    const tokenValue = token ?? '<ORQESTRIA_AGENT_TOKEN>'; // i18n-ignore: configuration placeholder
    const projectId = view.projectIds[0] ?? projects[0]?.id ?? '<PROJECT_ID>'; // i18n-ignore: command placeholder
    const config = JSON.stringify({ mcpServers: { orqestria: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${tokenValue}` } } } }, null, 2); // i18n-ignore: HTTP authorization syntax
    // These are literal commands and tool arguments, not UI prose.
    const cli = ['orqestria agent tools', 'orqestria agent call create_work_item --input task.json', `orqestria agent watch --project ${projectId} --after 0`, 'orqestria agent mcp'].join('\n'); // i18n-ignore: literal CLI commands
    // Model input for any MCP-capable agent: pasted whole, so it carries endpoint, token and first steps.
    const agentCommand = [
      'Connect to Orqestria as an MCP server and use it to submit and follow work.', // i18n-ignore: model input
      `Endpoint: ${endpoint}`, `Header: Authorization: Bearer ${tokenValue}`, '', // i18n-ignore: model input
      `Claude Code: claude mcp add --transport http orqestria ${endpoint} --header "Authorization: Bearer ${tokenValue}"`, // i18n-ignore: model input
      'Other MCP clients, HTTP configuration:', config, '', // i18n-ignore: model input
      `Stdio clients: ORQESTRIA_AGENT_URL=${endpoint} ORQESTRIA_AGENT_TOKEN=${tokenValue} orqestria agent mcp`, '', // i18n-ignore: model input
      'Then call list_projects, create_work_item and start_work_item; follow progress with get_work_item or read_events. Every write needs a unique requestId.', // i18n-ignore: model input
    ].join('\n'); // i18n-ignore: model input and literal commands
    const copyAgent = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.external_copy_agent());
    copyAgent.addEventListener('click', () => {
      void navigator.clipboard.writeText(agentCommand).then(() => { live.textContent = m.external_copied(); }, err => { error.textContent = errorMessage(err); });
    });
    const examples = JSON.stringify({ projectId, requestId: '<UNIQUE_REQUEST_ID>', type: 'task', title: '<TASK_TITLE>', description: '<TASK_DESCRIPTION>', acceptance: ['<ACCEPTANCE_CRITERION>'] }, null, 2);
    root.replaceChildren(h('div', { class: 'external-settings' },
      h('p', { class: 'page-lead' }, m.external_intro()), error, live,
      h('section', { class: 'int-card' }, h('p', {}, view.enabled ? m.external_enabled() : m.external_disabled()), h('p', {}, m.external_scope()),
        h('fieldset', {}, h('legend', {}, m.external_projects()),
          h('label', { class: 'external-choice' }, all, h('span', {}, m.external_scope_all(), ' ', h('span', { class: 'dash-muted' }, m.external_scope_all_hint()))),
          h('label', { class: 'external-choice' }, selected, h('span', {}, m.external_scope_selected(), ' ', count)),
          list, empty),
        h('label', { class: 'external-choice' }, register, m.external_register()), h('p', { class: 'dash-muted' }, m.external_register_hint()),
        h('div', { class: 'kb-actions' }, issue, revoke)),
      ...(token ? [h('p', {}, m.external_once()), h('div', { class: 'kb-actions' }, copyAgent), h('p', { class: 'dash-muted' }, m.external_copy_agent_hint()), code(m.external_token(), token)] : []),
      code(m.external_endpoint(), endpoint), h('p', { class: 'dash-muted' }, m.external_network()),
      code(m.external_config(), config),
      h('h2', {}, m.external_cli()), h('p', {}, m.external_cli_hint()), code(m.external_commands(), cli),
      code('stdio MCP', JSON.stringify({ mcpServers: { orqestria: { command: 'orqestria', args: ['agent', 'mcp'], env: { ORQESTRIA_AGENT_URL: endpoint, ORQESTRIA_AGENT_TOKEN: tokenValue } } } }, null, 2)), // i18n-ignore: protocol names
      h('h2', {}, m.external_workflow()), h('p', {}, m.external_workflow_hint()), code('task.json', examples), // i18n-ignore: filename
      h('h2', {}, m.external_events()), h('p', {}, m.external_events_hint())));
    sync();
  };
  render();
}
