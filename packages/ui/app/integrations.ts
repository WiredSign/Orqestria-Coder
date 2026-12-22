import { MediaConnectionCard, isMediaProvider, renderMediaSettings } from './mediaConnections';
import { specialistRole } from '../src/specialistLabels';
/**
 * Integrations page: one card per integration of the project, each with an on/off switch and a
 * Configure link to its own settings page (#/integrations/<id>). Sentry is the first one, then the
 * built-in error tracking (app/errorTracking.ts: Sentry's alternative, on unless Sentry is), the
 * built-in Context7 (app/context7Settings.ts: in every agent run, the same for every project). After
 * them come the MCP servers each CLI knows (Claude Code, Codex, Antigravity), as read-only cards with
 * a Details link (#/integrations/mcp-<cli>) to a page that lists every server of that CLI and lets
 * the person give a server to a team agent of that CLI, with an instruction. Last comes the "Add MCP
 * server" tile (app/mcpInstall.ts), which installs a server into the CLIs the person picks; each
 * Details page has the same dialog behind "+ Add server". On a Details page, a server Orqestria
 * installed is marked and can be removed, and each of the person's own servers has "Tools", the
 * dialog that sets which of its tools agents' runs may call.
 *
 * Sentry settings (MASTER-PRD "Sentry") and the issues it linked to Bug cards. Credentials are
 * write-only here: the runtime stores them as references and only reports whether they are set.
 *
 * Setup is token first: a new connection shows only the token until it has loaded the
 * organizations; then the projects and environments it can see are offered as choices, so
 * nothing has to be typed as a slug. The webhook is optional (the runtime polls with the token),
 * so it lives under Advanced with the other settings that have good defaults.
 */
import { m } from '@orqestria/i18n';
import {
  ApiError, type McpAssignment, type McpInstall, type McpInstallResult, type McpServerRow, type McpSnapshot, type McpStatus, type OrqestriaClient, type ProviderId, type SentryChoice,
  type SentryIntegration, type SentryOptions, type ServerAgent,
} from '../src/client/api';
import { append, h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { confirmAction } from '../src/render/confirmDialog';
import { renderDBHubSettings, renderDBHubTile, DBHUB_NAME } from './dbhubSettings';
import { renderCloudflareSettings, renderCloudflareTile, CLOUDFLARE_NAME } from './cloudflareSettings';
import { codexContext7Off, CONTEXT7_NAME, renderContext7Settings, renderContext7Tile } from './context7Settings';
import { timeAgo } from './dashboard';
import { renderErrorsSettings, renderErrorsTile } from './errorTracking';
import { renderKeysTile } from './projectKeys';
import { renderImagesTile } from './imagesSettings';
import { renderDocumentsTile } from './documentsSettings';
import { CLI_NAME, cliMark, errorMessage as message, markSvg, MCP_CLIS, TOOL_POLICY_NAME } from './mcpClis';
import { installedCount, openAddDialog, openToolsDialog, renderAddTile, type AddDialogDeps } from './mcpInstall';
import { openWebhookGuide } from './sentryWebhookGuide';

export interface IntegrationsPageDeps {
  client: OrqestriaClient;
  projectId: string | null;
  openWorkItem: (workItemId: string) => void;
  /** The integration whose settings are open (#/integrations/sentry), or null for the cards. */
  integration?: string | null;
}

const DEFAULT_BASE_URL = 'https://sentry.io';

const modes = (): Array<{ id: SentryIntegration['mode']; title: string; text: string }> => [
  { id: 'monitor', title: m.integrations_mode_monitor(), text: m.integrations_mode_monitor_text() },
  { id: 'auto_investigate', title: m.integrations_mode_investigate_title(), text: m.integrations_mode_investigate_text() },
  { id: 'auto_fix', title: m.integrations_mode_fix_title(), text: m.integrations_mode_fix_text() },
];

const modeLabel = (mode: SentryIntegration['mode']): string =>
  mode === 'monitor' ? m.integrations_mode_monitor() : mode === 'auto_investigate' ? m.integrations_mode_investigate() : m.integrations_mode_fix();

/** Opens a link in a new tab without handing it this page. */
const NEW_TAB_REL = 'noopener noreferrer'; // i18n-ignore: a rel value

/**
 * A message whose {inputs} are nodes (a link, a <time>): it is rendered with markers in their place
 * and split back into text and those nodes, so a translation can put them where its grammar needs.
 */
function compose<K extends string>(render: (marks: Record<K, string>) => string, parts: Record<K, Node>): Array<Node | string> {
  const marks = Object.fromEntries(Object.keys(parts).map((key) => [key, `\u0001${key}\u0001`])) as Record<K, string>;
  return render(marks).split('\u0001').map((piece, i) => (i % 2 ? parts[piece as K] : piece)).filter((piece) => piece !== '');
}

/** What a reconcile did, per outcome the runtime reports; an unknown one shows as it came. */
function outcomeText(outcome: string, count: number): string {
  if (outcome === 'created') return m.integrations_outcome_created({ count });
  if (outcome === 'updated') return m.integrations_outcome_updated({ count });
  if (outcome === 'reopened') return m.integrations_outcome_reopened({ count });
  if (outcome === 'ignored') return m.integrations_outcome_ignored({ count });
  return `${count} ${outcome}`;
}

/** Environments ticked when a project is picked for the first time: production only, if it exists. */
export function defaultEnvironments(names: string[]): string[] {
  return names.filter((n) => /^prod(uction)?$/i.test(n));
}

export async function renderIntegrationsPage(root: HTMLElement, deps: IntegrationsPageDeps): Promise<void> {
  const { projectId } = deps;
  if (!projectId) {
    root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('h2', {}, m.integrations_no_project_title()), h('p', {}, m.integrations_no_project_text())));
    return;
  }
  const mcpProvider = deps.integration ? MCP_PROVIDER_BY_PAGE.get(deps.integration) : undefined;
  if (isMediaProvider(deps.integration)) renderMediaSettings(root, deps.client, projectId, deps.integration);
  else if (deps.integration === 'sentry') await renderSentrySettings(root, deps, projectId);
  else if (deps.integration === 'dbhub') await renderDBHubSettings(root, deps.client, projectId);
  else if (deps.integration === 'cloudflare') await renderCloudflareSettings(root, deps.client, projectId);
  else if (deps.integration === 'context7') await renderContext7Settings(root, deps.client, projectId);
  else if (deps.integration === 'errors') await renderErrorsSettings(root, deps.client, projectId, deps.openWorkItem);
  else if (mcpProvider) await renderMcpDetails(root, deps, projectId, mcpProvider);
  else await renderIntegrationCards(root, deps, projectId);
}

const SENTRY_SETTINGS = '#/integrations/sentry';

const NAMES: Record<string, () => string> = { sentry: () => 'Sentry', context7: () => CONTEXT7_NAME, dbhub: () => DBHUB_NAME, cloudflare: () => CLOUDFLARE_NAME, errors: () => m.integrations_errors_name() };

/** Sentry's mark (Simple Icons, CC0), drawn in the current text colour. */
const SENTRY_MARK = 'M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z';

function sentryLogo(className: string): SVGSVGElement {
  return markSvg(SENTRY_MARK, className);
}

/** The name shown under the page title while an integration's settings are open. */
export function integrationName(id: string): string {
  const provider = MCP_PROVIDER_BY_PAGE.get(id);
  return provider ? CLI_NAME[provider] : NAMES[id]?.() ?? id;
}

/**
 * Turns a saved Sentry integration on or off. Only the identity goes along, so the runtime keeps
 * the mode, environments, level and credentials as they were saved.
 */
function sentrySwitch(client: OrqestriaClient, projectId: string, integration: SentryIntegration, error: HTMLElement, onChanged: (enabled: boolean) => void): HTMLInputElement {
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: integration.enabled, 'aria-label': m.integrations_sentry_enabled(), title: integration.enabled ? m.common_on() : m.common_off() });
  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    error.textContent = '';
    try {
      await client.configureSentry(projectId, { organization: integration.organization, project: integration.project, baseUrl: integration.baseUrl, enabled });
      integration.enabled = enabled;
      toggle.title = enabled ? m.common_on() : m.common_off();
      onChanged(enabled);
    } catch (err) {
      toggle.checked = !enabled;
      error.textContent = message(err);
    } finally {
      toggle.disabled = false;
    }
  });
  return toggle;
}

const statusPill = (integration: SentryIntegration | null) => !integration
  ? h('span', { class: 'kb-pill kb-pill--gray' }, m.integrations_status_not_set_up())
  : h('span', { class: `kb-pill kb-pill--${integration.enabled ? 'green' : 'gray'}` }, integration.enabled ? m.integrations_status_connected() : m.integrations_status_disabled());

/** The Details page of each CLI's MCP servers (#/integrations/<page>). */
export const MCP_PAGES: Record<ProviderId, string> = { 'claude-code': 'mcp-claude-code', codex: 'mcp-codex', antigravity: 'mcp-antigravity' };

/** The CLI behind a Details page's hash. */
const MCP_PROVIDER_BY_PAGE = new Map(MCP_CLIS.map((provider) => [MCP_PAGES[provider], provider]));

const mcpKind = (provider: ProviderId): string => provider === 'claude-code' ? m.integrations_mcp_kind_claude() : m.integrations_mcp_kind_servers();

const mcpDescription = (provider: ProviderId): string =>
  provider === 'claude-code' ? m.integrations_mcp_description_claude()
    : provider === 'codex' ? m.integrations_mcp_description_codex()
      : m.integrations_mcp_description_antigravity();

/** What a CLI's tile says: the status pill, the count line and the agents line (both empty when the tile does not show them). */
export interface McpTileSummary {
  pill: { text: string; tone: 'green' | 'amber' | 'red' | 'gray' };
  count: string;
  agents: string;
}

/** How many of a CLI's servers are up (Claude Code checked each one; Codex and Antigravity only say on or off), need sign-in, or failed. */
function mcpCounts(snapshot: McpSnapshot): { up: number; total: number; needSignIn: number; failed: number } {
  const howMany = (...statuses: McpStatus[]) => snapshot.servers.filter((s) => statuses.includes(s.status)).length;
  const up = snapshot.provider === 'claude-code' ? howMany('connected') : howMany('on', 'on_signed_in');
  return { up, total: snapshot.servers.length, needSignIn: howMany('needs_sign_in'), failed: howMany('failed') };
}

/** "16 of 30 connected" or "11 of 14 on"; empty for an empty list. */
const mcpUpText = (snapshot: McpSnapshot, { up, total }: { up: number; total: number }): string =>
  !total ? '' : snapshot.provider === 'claude-code' ? m.integrations_mcp_connected_count({ connected: up, total }) : m.integrations_mcp_on_count({ enabled: up, total });

export function mcpTileSummary(snapshot: McpSnapshot, assignments: McpAssignment[], agents: ServerAgent[]): McpTileSummary {
  if (snapshot.cli !== 'ok') {
    return { pill: { text: snapshot.cli === 'check_failed' ? m.setup_auth_check_failed() : snapshot.cli === 'not_installed' ? m.integrations_mcp_not_installed() : m.integrations_mcp_not_signed_in(), tone: 'gray' }, count: '', agents: '' };
  }
  const { servers } = snapshot;
  const claude = snapshot.provider === 'claude-code';
  const counts = mcpCounts(snapshot);
  const { up, needSignIn, failed } = counts;
  const count = [mcpUpText(snapshot, counts), failed ? m.integrations_mcp_failed({ count: failed }) : null].filter((part) => part).join(' · ');

  const names = new Map(agents.map((a) => [a.id, a.name]));
  const assigned = [...new Set(assignments.filter((a) => a.provider === snapshot.provider).map((a) => names.get(a.agentId)))].filter((name) => name !== undefined);

  // First match wins. Green only when every server is up: off, not configured and the like are
  // gray, and a list that is missing or empty is never "all on".
  const notUp = servers.length - up - needSignIn - failed;
  const pill: McpTileSummary['pill'] =
    needSignIn ? { text: m.integrations_mcp_needs_sign_in({ count: needSignIn }), tone: 'amber' }
      : failed ? { text: m.integrations_mcp_failed({ count: failed }), tone: 'red' }
        : snapshot.checkedAt === null ? { text: m.integrations_mcp_not_checked(), tone: 'gray' }
          : !servers.length ? { text: snapshot.error ? m.integrations_mcp_list_failed() : m.integrations_mcp_no_servers(), tone: 'gray' }
            : notUp ? { text: claude ? m.integrations_mcp_not_configured_count({ count: notUp }) : m.integrations_mcp_off_count({ count: notUp }), tone: 'gray' }
              : { text: claude ? m.integrations_mcp_all_connected() : m.integrations_mcp_all_on(), tone: 'green' };
  return { pill, count, agents: assigned.length ? assigned.join(', ') : m.integrations_mcp_no_agent() };
}

/** A CLI's read-only tile: no switch, since Orqestria only reads what the CLI knows. */
function mcpTile(snapshot: McpSnapshot, assignments: McpAssignment[], agents: ServerAgent[]): HTMLElement {
  const { provider } = snapshot;
  const name = CLI_NAME[provider];
  const summary = mcpTileSummary(snapshot, assignments, agents);
  const detail = (iconName: string, ...content: Array<Node | string>) => h('p', { class: 'int-tile__detail' }, icon(iconName), ...content);
  const lines = snapshot.cli !== 'ok'
    ? [detail('bx-info-circle', snapshot.cli === 'check_failed' ? m.setup_auth_check_failed_note() : snapshot.cli === 'not_installed' ? m.integrations_mcp_hint_not_installed({ cli: name }) : m.integrations_mcp_hint_not_signed_in({ cli: name }))]
    : [
      summary.count ? detail('bx-plug', summary.count) : null,
      detail('bx-bot', summary.agents),
      snapshot.checkedAt ? detail('bx-refresh', h('span', {}, ...compose((marks) => m.integrations_mcp_checked_ago(marks), { ago: timeAgo(snapshot.checkedAt) }))) : null,
    ];
  return h('article', { class: `int-tile${snapshot.cli === 'ok' ? '' : ' is-inactive'}`, 'aria-label': name },
    h('div', { class: 'int-tile__head' },
      h('div', { class: `int-tile__logo int-tile__logo--${provider}`, 'aria-hidden': 'true' }, cliMark(provider, 'int-tile__mark')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, name), h('span', {}, mcpKind(provider))),
      h('span', { class: 'kb-pill kb-pill--gray' }, m.integrations_mcp_read_only())),
    h('p', { class: 'int-tile__description' }, mcpDescription(provider)),
    h('div', { class: 'int-tile__status' }, h('span', { class: `kb-pill kb-pill--${summary.pill.tone}` }, summary.pill.text)),
    ...lines,
    h('a', { href: `#/integrations/${MCP_PAGES[provider]}`, class: 'int-tile__configure' }, m.integrations_mcp_details()));
}

const MCP_STATUS: Record<McpStatus, { tone: McpTileSummary['pill']['tone']; text: () => string }> = {
  connected: { tone: 'green', text: m.integrations_status_connected },
  needs_sign_in: { tone: 'amber', text: m.integrations_mcp_status_needs_sign_in },
  failed: { tone: 'red', text: m.integrations_mcp_status_failed },
  not_configured: { tone: 'gray', text: m.integrations_mcp_status_not_configured },
  on: { tone: 'green', text: m.common_on },
  on_signed_in: { tone: 'green', text: m.integrations_mcp_status_on_signed_in },
  off: { tone: 'gray', text: m.common_off },
  unknown: { tone: 'gray', text: m.integrations_mcp_status_unknown },
};

/** A server's state as its CLI reported it; a state this page does not know shows as Unknown. */
function mcpStatusPill(status: McpStatus): HTMLElement {
  const { tone, text } = MCP_STATUS[status] ?? MCP_STATUS.unknown;
  return h('span', { class: `kb-pill kb-pill--${tone}` }, text());
}

const mcpProjectText = (inProject: McpServerRow['inProject']): string =>
  inProject === 'all' ? m.integrations_mcp_project_all()
    : inProject === 'this' ? m.integrations_mcp_project_this()
      : inProject === 'off' ? m.integrations_mcp_project_off()
        : '—';

const MCP_SCOPE: Record<NonNullable<McpServerRow['scope']>, () => string> = {
  user: m.integrations_mcp_scope_user,
  local: m.integrations_mcp_scope_local,
  project: m.integrations_mcp_scope_project,
};

/** Antigravity: whether the person granted any tool of the server in Antigravity. */
const hasGrant = (server: McpServerRow): boolean => server.grant === 'all' || Boolean(server.grant?.length);

const grantText = (server: McpServerRow): string =>
  server.grant === 'all' ? m.integrations_mcp_grant_all() : server.grant?.length ? m.integrations_mcp_grant_tools({ count: server.grant.length }) : m.integrations_mcp_grant_none();

/** The muted line under a server's name: how it connects and, where the CLI says so, its scope, OAuth or grant. */
function mcpKindLine(server: McpServerRow, provider: ProviderId): string {
  return [
    server.transport,
    server.host,
    provider === 'claude-code' && server.kind === 'own' && server.scope ? MCP_SCOPE[server.scope]() : null,
    server.oauth ? 'OAuth' : null,
    provider === 'antigravity' ? grantText(server) : null,
  ].filter((part) => part).join(' · ');
}

/** What to do about a row in the CLI itself: Orqestria never signs in or grants for the person. */
function mcpHints(server: McpServerRow, provider: ProviderId): string[] {
  const signIn = server.status === 'needs_sign_in';
  return [
    provider === 'claude-code' && signIn ? (server.kind === 'connector' ? m.integrations_mcp_signin_connector() : m.integrations_mcp_signin_claude()) : null,
    provider === 'codex' && signIn ? m.integrations_mcp_signin_codex({ name: server.name }) : null,
    provider === 'antigravity' && !hasGrant(server) ? m.integrations_mcp_hint_grant({ name: server.name }) : null,
    provider === 'codex' && server.cannotDisable ? m.integrations_mcp_cannot_disable() : null,
    provider === 'codex' && server.plugins?.length && !server.cannotDisable ? m.integrations_mcp_codex_plugin({ plugin: server.plugins.join(', ') }) : null,
  ].filter((hint) => hint !== null);
}

/** A server a run can use: Claude Code checked it, or Codex and Antigravity have it switched on (the runtime's own rule). */
const RUNNABLE: readonly McpStatus[] = ['connected', 'on', 'on_signed_in'];

/** The team agents that can get a server of this CLI: the active ones that run on it (the team list leaves out Cortex), minus `taken` (they have the server already). */
const assignableAgents = (agents: ServerAgent[], provider: ProviderId, taken: ReadonlySet<string> = new Set()): ServerAgent[] =>
  agents.filter((agent) => agent.active && agent.provider === provider && !taken.has(agent.id));

/** The agents that already have this server of this CLI; the runtime refuses to give it to one twice. */
const agentsWith = (assignments: McpAssignment[], provider: ProviderId, serverName: string): Set<string> =>
  new Set(assignments.filter((a) => a.provider === provider && a.serverName === serverName).map((a) => a.agentId));

const cliName = (provider: string): string => CLI_NAME[provider as ProviderId] ?? provider;

/** Which CLIs the add dialog can install into (installed and signed in, as their snapshots say), and why the others cannot. */
function cliReadiness(snapshots: Record<ProviderId, McpSnapshot>): Pick<AddDialogDeps, 'providersOk' | 'unavailable'> {
  const unavailable: NonNullable<AddDialogDeps['unavailable']> = {};
  for (const provider of MCP_CLIS) {
    const { cli } = snapshots[provider];
    if (cli !== 'ok') unavailable[provider] = cli;
  }
  return { providersOk: MCP_CLIS.filter((provider) => snapshots[provider].cli === 'ok'), unavailable };
}

/**
 * Whether the runtime takes an assignment for this server (it checks the same when saving): a server
 * that is off is not offered, and Claude Code agents only get the person's own servers whose
 * definition sits in a config file (they have a scope), not connectors or plugin servers.
 */
function canAssign(server: McpServerRow, provider: ProviderId): boolean {
  if (server.status === 'off') return false;
  return provider !== 'claude-code' || (server.kind === 'own' && Boolean(server.scope));
}

/** Why a server that is not off cannot be given to an agent: the person's own Claude server that is in no config file says so; connectors and plugin servers are not theirs to hand out. */
const notAssignableText = (server: McpServerRow): string =>
  server.kind === 'own' ? m.integrations_mcp_not_in_claude_config() : m.integrations_mcp_not_for_claude_agents();

/**
 * Why a run would not get this assignment, as the runtime decides it; null when it does. The agent's
 * own reasons come first, since connecting the server again would not help an agent that moved away.
 * A server with no row (it left the CLI's list) is as good as not connected, and so is a Claude one
 * whose definition is in no config file (no scope): the run has nothing to copy for it.
 */
function staleReason(agent: ServerAgent, server: McpServerRow | undefined, provider: ProviderId): string | null {
  if (agent.provider !== provider) return m.integrations_mcp_warn_other_cli({ agent: agent.name, cli: cliName(agent.provider) });
  if (!agent.active) return m.integrations_mcp_warn_agent_off({ agent: agent.name });
  if (!server || !RUNNABLE.includes(server.status) || server.inProject === 'off') return m.integrations_mcp_warn_not_connected();
  if (provider === 'claude-code' && !server.scope) return m.integrations_mcp_warn_not_connected();
  if (provider === 'antigravity' && !hasGrant(server)) return m.integrations_mcp_warn_no_grant();
  return null;
}

/** An assigned agent: its avatar and name, a warning when a run would not get the server, and a click that edits the instruction. */
function agentChip(agent: ServerAgent, warning: string | null, edit: () => void): HTMLElement {
  const avatar = renderAvatar({ id: agent.id, name: agent.name, avatarUrl: agent.avatarUrl }, agent.name, 'int-mcp__avatar');
  avatar.setAttribute('aria-hidden', 'true');
  avatar.removeAttribute('title'); // so the chip's own title (the warning) shows over the avatar too
  const chip = h('button', { type: 'button', class: `int-mcp__chip${warning ? ' is-warn' : ''}`, ...(warning ? { title: warning } : {}) },
    avatar,
    h('span', { class: 'int-mcp__chip-name' }, agent.name),
    warning ? h('span', { class: 'int-mcp__warn', 'aria-hidden': 'true' }, '⚠') : null);
  chip.addEventListener('click', edit);
  return chip;
}

/**
 * What the rows need besides themselves: this CLI's assignments, the team and the dialog that adds or
 * edits one (the Agents cells); what Orqestria installed, Tools and Remove (the actions).
 */
interface McpAgentsContext {
  provider: ProviderId;
  assignments: McpAssignment[];
  /** The team; null when it could not be loaded, which leaves out the chips and what depends on knowing the agents. */
  agents: ServerAgent[] | null;
  assign: (serverName: string, existing?: McpAssignment) => void;
  /** What Orqestria installed into this CLI that this project sees (shared, or Claude Code's local scope here); empty when unknown. */
  installs: McpInstall[];
  /** Opens a server's Tools dialog; the focus goes back to `button`. */
  openTools: (serverName: string, button: HTMLButtonElement) => void;
  /** Asks first, then removes a server Orqestria installed. */
  remove: (install: McpInstall) => void;
}

/**
 * The Agents cell of a row: a chip per agent assigned to the server, then "+ Assign agent", or why
 * there is none. A server that is off keeps the chips it has, so a stale assignment can be removed.
 */
function agentsCell(server: McpServerRow, ctx: McpAgentsContext): HTMLElement {
  const { provider, agents } = ctx;
  const byId = new Map((agents ?? []).map((agent) => [agent.id, agent]));
  const chips = ctx.assignments
    .filter((a) => a.serverName === server.name)
    .flatMap((a) => {
      const agent = byId.get(a.agentId);
      return agent ? [agentChip(agent, staleReason(agent, server, provider), () => ctx.assign(server.name, a))] : [];
    });
  const note = (text: string) => h('span', { class: 'int-mcp__none' }, text);

  let last: HTMLElement | null = null;
  if (!canAssign(server, provider)) {
    if (!chips.length) last = note(server.status === 'off' ? '—' : notAssignableText(server));
  } else if (agents) {
    // No button once every agent of the CLI has the server: the chips already say so.
    if (!assignableAgents(agents, provider).length) {
      last = note(m.integrations_mcp_no_agent_on_cli({ cli: CLI_NAME[provider] }));
    } else if (assignableAgents(agents, provider, agentsWith(ctx.assignments, provider, server.name)).length) {
      last = h('button', { type: 'button', class: 'int-mcp__add' }, m.integrations_mcp_assign_agent());
      last.addEventListener('click', () => ctx.assign(server.name));
    }
  }
  return h('td', { class: 'int-mcp__agents' }, ...chips, last);
}

/**
 * The install behind a row: Orqestria installed a server of this name into this CLI, for every
 * project or for this one. Claude Code shows a name once, with the scope that wins (local, then
 * project, then user): the row is Orqestria's only in the scope it was installed in, so a server
 * the person made in another scope is not marked, and its Remove cannot take away a hidden copy.
 */
const installOf = (server: McpServerRow, ctx: McpAgentsContext): McpInstall | undefined =>
  server.kind === 'own'
    ? ctx.installs.find((install) => install.name === server.name && (ctx.provider !== 'claude-code' || install.scope === server.scope))
    : undefined;

/**
 * The actions of a row: Tools on the person's own servers whose name the tool routes take (another
 * name says why it has none), and Remove on a server Orqestria installed. Connectors and plugin
 * servers are not the person's: their cell stays empty.
 */
function actionsCell(server: McpServerRow, install: McpInstall | undefined, ctx: McpAgentsContext): HTMLElement {
  const cell = h('td', { class: 'int-mcpi-row__actions' });
  if (server.kind === 'own' && TOOL_POLICY_NAME.test(server.name)) {
    const tools = h('button', { type: 'button', class: 'cai-button int-mcpi-row__tools', 'data-server': server.name, 'aria-label': m.integrations_mcp_tools_button_label({ name: server.name }) }, m.integrations_mcp_tools_button());
    tools.addEventListener('click', () => ctx.openTools(server.name, tools));
    cell.appendChild(tools);
  } else if (server.kind === 'own') {
    cell.appendChild(h('span', { class: 'int-mcp__none' }, m.integrations_mcp_tools_bad_name()));
  }
  if (install) {
    const remove = h('button', { type: 'button', class: 'cai-button int-mcpi-row__remove', 'aria-label': m.integrations_mcp_install_remove_label({ name: server.name }) }, m.common_remove());
    remove.addEventListener('click', () => ctx.remove(install));
    cell.appendChild(remove);
  }
  return cell;
}

/** A row; `actions`: its table has the actions column (it lists some of the person's own servers). */
function mcpRow(server: McpServerRow, ctx: McpAgentsContext, actions: boolean): HTMLElement {
  const kind = mcpKindLine(server, ctx.provider);
  const install = installOf(server, ctx);
  const name = h('div', { class: 'int-mcp__name' }, server.name);
  return h('tr', {},
    h('td', {},
      install ? h('div', { class: 'int-mcpi-row__title' }, name, h('span', { class: 'int-mcpi-mark' }, m.integrations_mcp_install_mark())) : name,
      kind ? h('div', { class: 'int-mcp__kind' }, kind) : null,
      install?.description ? h('div', { class: 'int-mcpi-row__description' }, install.description) : null,
      ...mcpHints(server, ctx.provider).map((hint) => h('div', { class: 'int-mcp__hint' }, hint))),
    h('td', {}, mcpStatusPill(server.status)),
    h('td', {}, mcpProjectText(server.inProject)),
    agentsCell(server, ctx),
    actions ? actionsCell(server, install, ctx) : null);
}

const needsAttention = (server: McpServerRow): boolean => server.status === 'needs_sign_in' || server.status === 'failed';

/** Servers that need sign-in or failed first, then the rest; each part by name. */
const byAttentionThenName = (a: McpServerRow, b: McpServerRow): number =>
  Number(needsAttention(b)) - Number(needsAttention(a)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });

function mcpTable(servers: McpServerRow[], ctx: McpAgentsContext): HTMLElement {
  const columns = [m.integrations_mcp_col_server(), m.integrations_mcp_col_connected(), m.integrations_mcp_col_project(), m.integrations_mcp_col_agents()];
  // Only the person's own servers have actions (Tools, Remove): connector and plugin tables have no such column.
  const actions = servers.some((server) => server.kind === 'own');
  return h('div', { class: 'int-mcp__scroll' },
    h('table', { class: `int-mcp__table${actions ? ' int-mcp__table--actions' : ''}` },
      h('thead', {}, h('tr', {},
        ...columns.map((column) => h('th', { scope: 'col' }, column)),
        // The actions speak for themselves; the column is named for screen readers.
        actions ? h('th', { scope: 'col' }, h('span', { class: 'visually-hidden' }, m.integrations_mcp_install_col_actions())) : null)),
      h('tbody', {}, ...[...servers].sort(byAttentionThenName).map((server) => mcpRow(server, ctx, actions)))));
}

/**
 * The assignments whose server has no row on the page: it left the CLI's list, the list is empty,
 * or the CLI cannot be listed. They are kept, as the runtime keeps them, and shown here with the
 * same chip so they can still be edited or removed; there is no "+ Assign agent" for a server that is gone.
 */
function mcpLeftovers(listed: McpServerRow[], ctx: McpAgentsContext): HTMLElement[] {
  const names = new Set(listed.map((server) => server.name));
  const byId = new Map((ctx.agents ?? []).map((agent) => [agent.id, agent]));
  const gone = new Map<string, HTMLElement[]>();
  for (const a of ctx.assignments) {
    const agent = byId.get(a.agentId);
    if (names.has(a.serverName) || !agent) continue;
    const chip = agentChip(agent, staleReason(agent, undefined, ctx.provider), () => ctx.assign(a.serverName, a));
    gone.set(a.serverName, [...(gone.get(a.serverName) ?? []), chip]);
  }
  if (!gone.size) return [];
  const servers = [...gone].sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  return [h('section', { class: 'int-mcp__card' },
    h('h2', { class: 'int-mcp__group-title' }, m.integrations_mcp_group_gone(), h('span', {}, String(gone.size))),
    h('ul', { class: 'int-mcp__gone' }, ...servers.map(([name, chips]) => h('li', {}, h('span', { class: 'int-mcp__gone-name' }, name), h('div', { class: 'int-mcp__gone-chips' }, ...chips)))))];
}

/** The pills of the summary bar: what needs the person first; when nothing does, the tile's own pill. */
function mcpBarPills(snapshot: McpSnapshot, summary: McpTileSummary): McpTileSummary['pill'][] {
  if (snapshot.cli !== 'ok') return [summary.pill];
  const { needSignIn, failed } = mcpCounts(snapshot);
  const urgent: McpTileSummary['pill'][] = [];
  if (needSignIn) urgent.push({ text: m.integrations_mcp_needs_sign_in({ count: needSignIn }), tone: 'amber' });
  if (failed) urgent.push({ text: m.integrations_mcp_failed({ count: failed }), tone: 'red' });
  return urgent.length ? urgent : [summary.pill];
}

/** "16 of 30 connected · checked 2 min ago", or whichever of the two parts there is; the pills beside it say who failed or needs sign-in. */
function mcpBarMeta(snapshot: McpSnapshot): Array<Node | string> {
  if (snapshot.cli !== 'ok') return [];
  const count = mcpUpText(snapshot, mcpCounts(snapshot));
  const checked = snapshot.checkedAt ? timeAgo(snapshot.checkedAt) : null;
  if (!checked) return count ? [count] : [];
  return count
    ? [count, ' · ', ...compose((ago) => m.integrations_checked_ago(ago), { ago: checked })]
    : compose((ago) => m.integrations_mcp_checked_ago(ago), { ago: checked });
}

/** What sits under the summary bar: the tables, or why there is nothing to list. */
function mcpLists(snapshot: McpSnapshot, ctx: McpAgentsContext): HTMLElement[] {
  const { provider, servers } = snapshot;
  if (snapshot.cli !== 'ok') {
    const text = snapshot.cli === 'check_failed' ? m.setup_auth_check_failed_note() : snapshot.cli === 'not_installed' ? m.integrations_mcp_hint_not_installed({ cli: CLI_NAME[provider] }) : m.integrations_mcp_hint_not_signed_in({ cli: CLI_NAME[provider] });
    return [h('p', { class: 'int-mcp__note' }, text), ...mcpLeftovers([], ctx)];
  }
  const note = provider === 'antigravity' ? h('p', { class: 'int-mcp__note' }, m.integrations_mcp_note_antigravity()) : null;
  if (provider !== 'claude-code') return [note, servers.length ? h('div', { class: 'int-mcp__card' }, mcpTable(servers, ctx)) : null, ...mcpLeftovers(servers, ctx)].filter((el) => el !== null);

  const groups: Array<[McpServerRow['kind'], string]> = [
    ['connector', m.integrations_mcp_group_connectors()],
    ['plugin', m.integrations_mcp_group_plugins()],
    ['own', m.integrations_mcp_group_own()],
  ];
  return [
    // Claude Code's read-only runs (plan mode) run only the tools a server marks as read-only.
    h('p', { class: 'int-mcp__note' }, m.integrations_mcp_note_claude()),
    ...groups.flatMap(([kind, title]) => {
      const group = servers.filter((s) => s.kind === kind);
      return group.length
        ? [h('section', { class: 'int-mcp__card' }, h('h2', { class: 'int-mcp__group-title' }, title, h('span', {}, String(group.length))), mcpTable(group, ctx))]
        : [];
    }),
    ...mcpLeftovers(servers, ctx),
  ];
}

/**
 * The page behind a CLI's Details link: every server it reports, with its state, whether it is on
 * in this project and the agents assigned to it. The servers are read-only, and only Refresh (or
 * the first visit, when the CLI was never listed) asks the CLI, because Claude Code starts every
 * server to check it. What the person can change here is which agent gets which server, the tool
 * policy of each of their own servers (Tools), and what Orqestria installed (Remove, "+ Add server").
 */
async function renderMcpDetails(root: HTMLElement, deps: IntegrationsPageDeps, projectId: string, provider: ProviderId): Promise<void> {
  const { client } = deps;
  /**
   * What Orqestria installed into this CLI that this project sees. Without it there are no marks and
   * no Remove, and the rest of the page stays: a runtime without the route (404) has none to show,
   * and any other failure says why (`failed`).
   */
  const readInstalls = async (): Promise<{ installs: McpInstall[] } | { failed: string | null }> => {
    try {
      return { installs: (await client.mcpInstalls()).filter((install) => install.provider === provider && (install.projectId === null || install.projectId === projectId)) };
    } catch (err) {
      return { failed: err instanceof ApiError && err.status === 404 ? null : message(err) };
    }
  };
  const [{ snapshots, assignments }, team, firstInstalls] = await Promise.all([client.mcp(projectId), client.team().catch(() => null), readInstalls()]);
  let snapshot = snapshots[provider];
  let mine = assignments.filter((a) => a.provider === provider);
  let installs: McpInstall[] = [];
  const installsError = h('p', { class: 'int-mcpi-row__installs-error', role: 'alert' });
  const takeInstalls = (read: Awaited<ReturnType<typeof readInstalls>>) => {
    installs = 'installs' in read ? read.installs : [];
    installsError.textContent = 'failed' in read && read.failed !== null ? m.integrations_mcp_install_list_failed({ reason: read.failed }) : '';
  };
  takeInstalls(firstInstalls);

  const refresh = h('button', { type: 'button', class: 'cai-button int-mcp__refresh' }, icon('bx-refresh'), m.integrations_mcp_refresh());
  const addServer = h('button', { type: 'button', class: 'cai-button int-mcpi-add' }, m.integrations_mcp_install_add_server());
  const bar = h('div', { class: 'int-mcp__bar' });
  const error = h('p', { class: 'int-tile__error int-mcp__error', role: 'alert' });
  /** What the last removal came to (and the note it brought): the row it was about is gone. */
  const notice = h('p', { class: 'int-mcpi-row__notice', role: 'status' });
  const lists = h('div', { class: 'int-mcp__lists' });
  /** The focus is on this page, or nowhere (what had it went away): it may be moved; elsewhere it stays. */
  const focusIsHere = (): boolean => {
    const active = document.activeElement;
    return !active || active === document.body || !active.isConnected || root.contains(active);
  };

  // What a saved or removed assignment changes is read back from the runtime, which is the one that checked it.
  const reload = async () => {
    try {
      mine = (await client.mcp(projectId)).assignments.filter((a) => a.provider === provider);
      draw();
    } catch (err) {
      error.textContent = message(err);
    }
  };
  const assign = (serverName: string, existing?: McpAssignment) =>
    openAssignDialog({ client, projectId, provider, serverName, agents: team ?? [], assignments: mine, existing, onSaved: () => void reload() });

  // After an install from the add dialog, or a removal: the runtime listed this CLI again, so its servers
  // (and what Orqestria installed) are read back too, while this page is still shown; the focus stays on
  // "+ Add server", which the redraw moved, unless the person has moved on from the page meanwhile.
  const reloadAll = async () => {
    try {
      const [next, nextInstalls] = await Promise.all([client.mcp(projectId), readInstalls()]);
      if (!root.contains(bar)) return;
      snapshot = next.snapshots[provider];
      mine = next.assignments.filter((a) => a.provider === provider);
      takeInstalls(nextInstalls);
      const here = focusIsHere();
      draw();
      if (here) addServer.focus();
    } catch (err) {
      error.textContent = message(err);
    }
  };

  const openTools = (serverName: string, button: HTMLButtonElement) => openToolsDialog({
    client, projectId, provider, server: serverName, opener: button,
    // A redraw while it was open replaced the button: the focus goes to the new one.
    onClose: () => {
      if (!button.isConnected) [...lists.querySelectorAll<HTMLButtonElement>('.int-mcpi-row__tools')].find((other) => other.dataset.server === serverName)?.focus();
    },
  });

  // Remove asks first; the CLI's own remove runs on the confirmation, which stays open with the CLI's
  // words when it fails. Once removed, the lists are read again and the page says what happened.
  const remove = (install: McpInstall) => {
    const cli = CLI_NAME[provider];
    let removed: McpInstallResult | null = null;
    notice.replaceChildren();
    void confirmAction({
      tone: 'delete',
      title: m.integrations_mcp_install_remove_title({ name: install.name, cli }),
      body: m.integrations_mcp_install_remove_body({ cli }),
      confirmLabel: m.common_remove(),
      busyLabel: m.integrations_mcp_install_removing(),
      cancelLabel: m.common_cancel(),
      action: async () => {
        try {
          const result = await client.removeMcpInstall(projectId, install.id);
          if (result.outcome !== 'removed') return { ok: false, reason: result.reason ?? m.integrations_mcp_install_remove_failed({ cli }) };
          removed = result;
          return { ok: true };
        } catch (err) {
          return { ok: false, reason: message(err) };
        }
      },
      // Once the confirmation is gone (the page is inert, and not read out, until then): the page says
      // what happened, and the focus goes to "+ Add server", since the row went with the server.
      afterClose: () => {
        if (!removed || !root.contains(bar)) return;
        // The note of a 'removed' answer (an Antigravity grant left in place) is display-ready: shown as it came.
        notice.replaceChildren(m.integrations_mcp_install_removed({ name: install.name, cli }), ...(removed.reason ? [' ', h('span', { class: 'int-mcpi-row__reason' }, removed.reason)] : []));
        if (focusIsHere()) addServer.focus();
      },
    }).then((result) => {
      if (!result?.ok || !removed || !root.contains(bar)) return;
      // No longer Orqestria's, even if the lists cannot be read again.
      installs = installs.filter((other) => other.id !== install.id);
      draw();
      void reloadAll();
    });
  };
  addServer.addEventListener('click', () => openAddDialog({
    client, projectId, preselect: provider, ...cliReadiness({ ...snapshots, [provider]: snapshot }),
    onDone: (installed) => {
      if (!installed || !root.contains(bar)) return;
      notice.replaceChildren();
      void reloadAll();
    },
  }));

  const draw = () => {
    const summary = mcpTileSummary(snapshot, mine, team ?? []);
    const meta = mcpBarMeta(snapshot);
    bar.replaceChildren(
      ...mcpBarPills(snapshot, summary).map((pill) => h('span', { class: `kb-pill kb-pill--${pill.tone}` }, pill.text)),
      ...(meta.length ? [h('span', { class: 'int-mcp__meta' }, ...meta)] : []),
      refresh,
      addServer);
    error.textContent = snapshot.error ?? '';
    lists.replaceChildren(...mcpLists(snapshot, { provider, assignments: mine, agents: team, assign, installs, openTools, remove }));
  };

  // A failed listing leaves the rows as they were and says why under the bar.
  const run = async () => {
    refresh.disabled = true;
    refresh.classList.add('is-running');
    error.textContent = '';
    notice.replaceChildren();
    try {
      snapshot = await client.refreshMcp(projectId, provider);
      draw();
    } catch (err) {
      error.textContent = message(err);
    } finally {
      refresh.disabled = false;
      refresh.classList.remove('is-running');
    }
  };
  refresh.addEventListener('click', () => void run());

  const lead = provider === 'claude-code' ? m.integrations_mcp_lead_claude() : provider === 'codex' ? m.integrations_mcp_lead_codex() : m.integrations_mcp_lead_antigravity();
  draw();
  root.replaceChildren(h('p', { class: 'page-lead' }, lead), bar, error, installsError, notice, lists);
  if (snapshot.cli === 'ok' && snapshot.checkedAt === null) void run();
}

export interface AssignDialogDeps {
  client: OrqestriaClient;
  projectId: string;
  provider: ProviderId;
  serverName: string;
  /** The team; the dialog offers the agents that can get a server of this CLI. */
  agents: ServerAgent[];
  /** The project's assignments: an agent that already has this server is not offered again. */
  assignments?: McpAssignment[];
  /** The assignment being edited: only its instruction changes, and it can be removed. Absent when assigning. */
  existing?: McpAssignment;
  /** Called once an assignment was saved or removed. */
  onSaved: () => void;
}

/**
 * Gives a server to a team agent of its CLI with an instruction (what the agent may do with it),
 * or, from an agent's chip, edits that instruction or removes the assignment. The runtime checks
 * the assignment again; what it refuses shows in the dialog, which stays open.
 */
export function openAssignDialog(deps: AssignDialogDeps): HTMLDialogElement {
  const { client, projectId, provider, serverName, existing } = deps;
  const cli = CLI_NAME[provider];
  const candidates = assignableAgents(deps.agents, provider, agentsWith(deps.assignments ?? [], provider, serverName));

  const dialog = h('dialog', { class: 'cai-dialog int-assign', 'aria-labelledby': 'int-assign-title' });
  const editedAgent = existing ? deps.agents.find((agent) => agent.id === existing.agentId)?.name ?? existing.agentId : null;
  const title = h('h2', { id: 'int-assign-title' }, editedAgent === null ? m.integrations_mcp_assign_title({ name: serverName }) : m.integrations_mcp_edit_title({ agent: editedAgent, name: serverName }));

  const agent = h('select', { required: true }, ...candidates.map((a) => h('option', { value: a.id }, `${[a.name, specialistRole(a)].filter((part) => part).join(' · ')} (${cli})`)));
  const instruction = h('textarea', { required: true, maxlength: 2000, rows: 5, placeholder: m.integrations_mcp_instruction_placeholder() });
  instruction.value = existing?.instruction ?? '';
  const error = h('p', { class: 'cai-error', role: 'alert' });

  const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.common_save());
  const remove = existing ? h('button', { type: 'button', class: 'cai-button int-assign__remove' }, m.common_remove()) : null;
  save.disabled = !existing && !candidates.length;

  const form = h('form', { method: 'dialog' },
    title,
    existing ? null : h('label', { class: 'cai-field' }, m.integrations_mcp_field_agent(), agent, h('span', { class: 'cai-field__hint' }, m.integrations_mcp_field_agent_hint({ cli }))),
    h('label', { class: 'cai-field' }, m.integrations_mcp_field_instruction(), instruction, h('span', { class: 'cai-field__hint' }, provider === 'claude-code' ? m.integrations_mcp_instruction_hint_claude() : m.integrations_mcp_instruction_hint())),
    error,
    h('div', { class: 'cai-dialog__actions int-assign__actions' }, remove, cancel, save));

  // Saved or removed: close and tell the page. Refused: say why and let the person try again.
  const settle = async (action: () => Promise<unknown>) => {
    error.textContent = '';
    save.disabled = true;
    if (remove) remove.disabled = true;
    try {
      await action();
      dialog.close();
      deps.onSaved();
    } catch (err) {
      error.textContent = message(err);
      save.disabled = false;
      if (remove) remove.disabled = false;
    }
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = instruction.value.trim();
    void settle(() => existing
      ? client.updateMcpAssignment(projectId, existing.id, text)
      : client.assignMcp(projectId, { provider, serverName, agentId: agent.value, instruction: text }));
  });
  remove?.addEventListener('click', () => void settle(() => client.removeMcpAssignment(projectId, existing!.id)));
  cancel.addEventListener('click', () => dialog.close());

  dialog.addEventListener('close', () => dialog.remove());
  dialog.appendChild(form);
  document.body.appendChild(dialog);
  dialog.showModal();
  (existing ? instruction : agent).focus();
  return dialog;
}

/** The collection: a card per integration with its switch, what it watches and a Configure link. */
async function renderIntegrationCards(root: HTMLElement, deps: IntegrationsPageDeps, projectId: string): Promise<void> {
  // The Context7, Images and MCP tiles are an extra: when their calls fail (a runtime that does not have them yet answers 404), Sentry still shows.
  const extras = Promise.allSettled([(async () => deps.client.mcp(projectId))(), (async () => deps.client.team())(), (async () => deps.client.mcpInstalls())(), (async () => deps.client.context7())(), (async () => deps.client.images())(), (async () => deps.client.errors(projectId))(), (async () => deps.client.projectKeys(projectId))(), (async () => deps.client.dbhub(projectId))(), (async () => deps.client.cloudflare(projectId))()]);
  const { integration, issues } = await deps.client.sentry(projectId);
  const documents = typeof deps.client.documents === 'function' ? renderDocumentsTile(deps.client, await deps.client.documents().catch(() => null)) : null;
  const [mcpResult, teamResult, installsResult, context7Result, imagesResult, errorsResult, keysResult, dbhubResult, cloudflareResult] = await extras;
  const mcp = mcpResult.status === 'fulfilled' ? mcpResult.value : null;
  const context7 = context7Result.status === 'fulfilled' ? renderContext7Tile(deps.client, context7Result.value, { codexSwitchedOff: codexContext7Off(mcp?.snapshots.codex) }) : null;
  const dbhub = renderDBHubTile(deps.client, projectId, dbhubResult.status === 'fulfilled' ? dbhubResult.value : null);
  const cloudflare = renderCloudflareTile(deps.client, projectId, cloudflareResult.status === 'fulfilled' ? cloudflareResult.value : null);
  const images = imagesResult.status === 'fulfilled' ? renderImagesTile(deps.client, imagesResult.value) : null;
  const errors = errorsResult.status === 'fulfilled' ? renderErrorsTile(deps.client, errorsResult.value) : null;
  // Shown once the project has a key; a task asks for the first one.
  const keys = keysResult.status === 'fulfilled' ? renderKeysTile(deps.client, projectId, keysResult.value.names) : null;
  const team = teamResult.status === 'fulfilled' ? teamResult.value : [];
  const installs = installsResult.status === 'fulfilled' ? installsResult.value : null;
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const status = h('div', { class: 'int-tile__status' }, statusPill(integration));
  const card = h('article', { class: `int-tile${integration?.enabled ? '' : ' is-inactive'}`, 'aria-label': 'Sentry' });

  // Without a token there is nothing to switch on, so the switch leads to the setup instead.
  let toggle: HTMLInputElement;
  if (integration) {
    toggle = sentrySwitch(deps.client, projectId, integration, error, (enabled) => {
      card.classList.toggle('is-inactive', !enabled);
      status.replaceChildren(statusPill(integration));
    });
  } else {
    toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', 'aria-label': m.integrations_sentry_enabled(), title: m.integrations_switch_set_up_first() });
    toggle.addEventListener('change', () => {
      toggle.checked = false;
      location.hash = SENTRY_SETTINGS;
    });
  }

  const watching = integration
    ? h('p', { class: 'int-tile__detail' }, icon('bx-target-lock'), `${integration.organization} / ${integration.project} · ${modeLabel(integration.mode)}`)
    : h('p', { class: 'int-tile__detail' }, icon('bx-info-circle'), m.integrations_not_connected());
  append(card,
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-tile__logo--sentry', 'aria-hidden': 'true' }, sentryLogo('int-tile__mark')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, 'Sentry'), h('span', {}, m.integrations_sentry_kind())),
      toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_sentry_description()),
    status,
    watching,
    integration ? h('p', { class: 'int-tile__detail' }, icon('bx-list-ul'), h('span', {}, m.integrations_linked_issue_count({ count: issues.length }),
      ...(integration.lastReconciledAt ? [' · ', ...compose((ago) => m.integrations_checked_ago(ago), { ago: timeAgo(integration.lastReconciledAt) })] : []))) : null,
    h('a', { href: SENTRY_SETTINGS, class: 'int-tile__configure' }, h('span', {}, integration ? m.integrations_configure() : m.integrations_set_up()), icon('bx-cog')),
    error);

  const snapshots = mcp?.snapshots;
  const assignments = mcp?.assignments ?? [];
  const tiles = new Map<ProviderId, HTMLElement>(snapshots ? MCP_CLIS.map((provider) => [provider, mcpTile(snapshots[provider], assignments, team)]) : []);
  // After the CLI tiles: add a server to any of them. An install draws the cards again, while they are
  // still shown, and the focus goes to the new tile's button; a redraw that fails leaves the page as it was.
  const afterInstall = async () => {
    if (!root.contains(grid)) return;
    await renderIntegrationCards(root, deps, projectId);
    root.querySelector<HTMLElement>('.int-mcpi-tile__open')?.focus();
  };
  const addTile = snapshots
    ? renderAddTile({
      installed: installs ? installedCount(installs, projectId) : null,
      onOpen: () => openAddDialog({
        client: deps.client, projectId, ...cliReadiness(snapshots),
        onDone: (installed) => {
          if (installed) afterInstall().catch(() => undefined);
        },
      }),
    })
    : null;
  const grid = h('div', { class: 'int-tiles' }, card, errors, keys, context7?.card, dbhub, cloudflare, images, documents, ...(['gemini', 'flow', 'flow-music'] as const).map((provider) => MediaConnectionCard(deps.client, projectId, provider, undefined, 'overview')), ...tiles.values(), addTile);
  root.replaceChildren(h('p', { class: 'page-lead' }, m.integrations_page_lead()), grid);
  if (!snapshots) return;

  // First visit: lists each CLI that can be asked and was never listed for the project, one after
  // another (Claude Code starts every server to check it, so it takes a while), and swaps each
  // tile for its new state as the answer comes. A listing that fails leaves its tile as it was;
  // the Details page has the Refresh button.
  void (async () => {
    for (const provider of MCP_CLIS) {
      const before = snapshots[provider];
      if (before.cli !== 'ok' || before.checkedAt !== null) continue;
      if (!root.contains(grid)) return; // the page was replaced meanwhile
      try {
        const snapshot = await deps.client.refreshMcp(projectId, provider);
        const next = mcpTile(snapshot, assignments, team);
        tiles.get(provider)!.replaceWith(next);
        tiles.set(provider, next);
        // Codex listed for the first time: whether the person's own context7 is off there.
        if (provider === 'codex') context7?.setCodexSwitchedOff(codexContext7Off(snapshot));
      } catch {
        // The tile stays as it was.
      }
    }
  })();
}

async function renderSentrySettings(root: HTMLElement, deps: IntegrationsPageDeps, projectId: string): Promise<void> {
  const { client } = deps;
  const { integration, issues } = await client.sentry(projectId);
  const rerender = () => void renderSentrySettings(root, deps, projectId);

  // Step 1: the token, which unlocks the lists below.
  const token = h('input', { type: 'password', autocomplete: 'off', maxlength: 500, placeholder: integration?.hasApiToken ? m.integrations_token_saved_placeholder() : m.integrations_token_placeholder() });
  const load = h('button', { type: 'button', class: 'cai-button' }, icon('bx-download'), m.integrations_load_projects());
  const tokenLink = h('a', { target: '_blank', rel: NEW_TAB_REL }, m.integrations_create_token());
  const loadStatus = h('p', { class: 'dash-muted', 'aria-live': 'polite' });

  // Step 2: what to watch, picked from what the token can see. A new connection shows it only
  // once the token has loaded the organizations, so the first screen is just the token.
  const step2 = h('div', { class: 'int-step2', hidden: !integration });
  const org = h('select', { required: true, disabled: true });
  const project = h('select', { required: true, disabled: true });
  const envBox = h('div', { class: 'int-envs' });

  // Needed before the token is used, so it sits with step 1, folded away.
  const baseUrl = h('input', { type: 'url', maxlength: 300, value: integration?.baseUrl ?? DEFAULT_BASE_URL });
  const selfHosted = h('details', { class: 'int-advanced', open: Boolean(integration && integration.baseUrl !== DEFAULT_BASE_URL) },
    h('summary', {}, m.integrations_self_hosted()),
    h('label', { class: 'cai-field' }, m.integrations_sentry_url(), baseUrl, h('span', { class: 'cai-field__hint' }, m.integrations_sentry_url_hint())));

  // Advanced: everything with a sensible default.
  const level = h('select', {}, ...['debug', 'info', 'warning', 'error', 'fatal'].map((l) => h('option', { value: l }, l)));
  level.value = integration?.minLevel ?? 'error';
  const dailyLimit = h('input', { type: 'number', min: 1, max: 1000, step: 1, inputmode: 'numeric', value: integration?.dailyRunLimit ?? '' });
  const secret = h('input', { type: 'password', autocomplete: 'off', maxlength: 500, placeholder: integration?.hasWebhookSecret ? m.integrations_secret_set_placeholder() : m.integrations_secret_placeholder() });

  // Straight to Sentry's forms. sentry.io serves settings on the organization's own subdomain;
  // self-hosted Sentry keeps the organization in the path of its settings.
  const integrationLink = h('a', { target: '_blank', rel: NEW_TAB_REL, class: 'cai-button cai-button--small wh-open' }, icon('bx-link-external'), m.integrations_open_form());
  const integrationFormUrl = () => {
    const base = (baseUrl.value.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const slug = /^[a-z0-9-]+$/i.test(org.value) ? org.value : null;
    if (base === DEFAULT_BASE_URL) return `${slug ? `https://${slug}.sentry.io` : base}/settings/developer-settings/new-internal/`;
    return `${base}/settings/${slug ? `${slug}/` : ''}developer-settings/new-internal/`;
  };
  const syncTokenLink = () => {
    const base = (baseUrl.value.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const host = base === DEFAULT_BASE_URL && /^[a-z0-9-]+$/i.test(org.value) ? `https://${org.value}.sentry.io` : base;
    tokenLink.setAttribute('href', `${host}/settings/account/api/auth-tokens/new-token/`);
    integrationLink.setAttribute('href', integrationFormUrl());
  };
  baseUrl.addEventListener('input', syncTokenLink);

  const fill = (select: HTMLSelectElement, items: SentryChoice[], chosen: string | null | undefined, placeholder: string) => {
    select.replaceChildren(h('option', { value: '' }, placeholder), ...items.map((c) => h('option', { value: c.slug }, c.name === c.slug ? c.slug : `${c.name} (${c.slug})`)));
    select.value = chosen && items.some((c) => c.slug === chosen) ? chosen : '';
    select.disabled = items.length === 0;
    if (select === org) syncTokenLink();
  };
  const renderEnvironments = (names: string[], checked: string[]) => {
    envBox.replaceChildren(...names.map((n) => h('label', { class: 'int-env' }, h('input', { type: 'checkbox', value: n, checked: checked.includes(n) }), n)));
    if (!names.length) envBox.appendChild(h('span', { class: 'dash-muted' }, m.integrations_all_environments()));
  };
  const checkedEnvironments = () => [...envBox.querySelectorAll<HTMLInputElement>('input:checked')].map((i) => i.value);

  // An existing integration shows its saved choices until the lists arrive (or if it has no token).
  if (integration) {
    fill(org, [{ slug: integration.organization, name: integration.organization }], integration.organization, m.integrations_choose_organization());
    fill(project, [{ slug: integration.project, name: integration.project }], integration.project, m.integrations_choose_project());
  } else {
    fill(org, [], null, m.integrations_load_projects_first());
    fill(project, [], null, m.integrations_load_projects_first());
  }
  renderEnvironments(integration?.environments ?? [], integration?.environments ?? []);

  // Only the newest request may change the form, so quick changes cannot land out of order.
  let latest = 0;
  const ask = async (input: { organization?: string; project?: string }): Promise<SentryOptions | null> => {
    const mine = ++latest;
    loadStatus.className = 'dash-muted';
    loadStatus.textContent = m.integrations_loading_from_sentry();
    load.disabled = true;
    try {
      const result = await client.sentryOptions(projectId, {
        ...(baseUrl.value.trim() ? { baseUrl: baseUrl.value.trim() } : {}),
        ...(token.value.trim() ? { apiToken: token.value.trim() } : {}),
        ...input,
      });
      if (mine !== latest) return null;
      loadStatus.textContent = '';
      return result;
    } catch (err) {
      if (mine === latest) {
        loadStatus.className = 'cai-error';
        loadStatus.textContent = message(err);
      }
      return null;
    } finally {
      if (mine === latest) load.disabled = false;
    }
  };
  const loadEnvironments = async () => {
    const result = await ask({ organization: org.value, project: project.value });
    if (!result) return;
    const names = result.environments ?? [];
    const saved = integration && integration.organization === org.value && integration.project === project.value;
    const checked = saved ? integration.environments : defaultEnvironments(names);
    renderEnvironments([...new Set([...names, ...checked])].sort(), checked);
  };
  const loadProjects = async () => {
    const result = await ask({ organization: org.value });
    if (!result) return;
    const projects = result.projects ?? [];
    const saved = integration?.organization === org.value && projects.some((p) => p.slug === integration.project) ? integration.project : null;
    fill(project, projects, saved ?? result.suggestedProject, projects.length ? m.integrations_choose_project() : m.integrations_no_projects());
    if (project.value) await loadEnvironments();
  };
  const loadOrganizations = async () => {
    const result = await ask({});
    if (!result) return;
    const orgs = result.organizations ?? [];
    const chosen = orgs.some((o) => o.slug === integration?.organization) ? integration!.organization : orgs.length === 1 ? orgs[0]!.slug : null;
    fill(org, orgs, chosen, orgs.length ? m.integrations_choose_organization() : m.integrations_no_organizations());
    step2.hidden = false;
    if (org.value) await loadProjects();
  };

  load.addEventListener('click', () => void loadOrganizations());
  token.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void loadOrganizations();
  });
  org.addEventListener('change', () => {
    syncTokenLink();
    fill(project, [], null, m.integrations_choose_project());
    renderEnvironments([], []);
    if (org.value) void loadProjects();
  });
  project.addEventListener('change', () => {
    renderEnvironments([], []);
    if (project.value) void loadEnvironments();
  });

  const modeChoices = h('div', { class: 'int-modes', role: 'radiogroup', 'aria-label': m.integrations_mode() },
    ...modes().map((mode) => h('label', { class: 'int-mode' },
      h('input', { type: 'radio', name: 'sentry-mode', value: mode.id, checked: (integration?.mode ?? 'auto_investigate') === mode.id }),
      h('div', {}, h('b', {}, mode.title), h('span', {}, mode.text)))));
  const guide = h('button', { type: 'button', class: 'cai-button cai-button--small wh-guide-button' }, icon('bx-help-circle'), m.integrations_guide_button());
  guide.addEventListener('click', () => void openWebhookGuide({ integrationUrl: integrationFormUrl(), webhookPath: integration?.webhookPath ?? null, localOrigin: location.origin }));
  const webhookHelp = h('div', { class: 'kb-alert' },
    h('b', {}, `${m.integrations_instant_title()} `),
    m.integrations_instant_text(),
    h('div', { class: 'wh-actions' }, guide, integrationLink),
    integration ? h('div', { class: 'int-url', 'data-volatile': '' }, m.integrations_webhook_path({ path: integration.webhookPath })) : null,
    h('div', { class: 'dash-muted', style: 'margin-top:6px' }, m.integrations_signature_note()));
  const advanced = h('details', { class: 'int-advanced' },
    h('summary', {}, m.integrations_advanced()),
    h('div', { class: 'int-grid' },
      h('label', { class: 'cai-field' }, m.integrations_lowest_level(), level, h('span', { class: 'cai-field__hint' }, m.integrations_lowest_level_hint())),
      h('label', { class: 'cai-field' }, m.integrations_sentry_daily_limit(), dailyLimit, h('span', { class: 'cai-field__hint' }, m.integrations_sentry_daily_limit_hint())),
      h('label', { class: 'cai-field' }, m.integrations_webhook_secret(), secret)),
    webhookHelp);

  const error = h('p', { class: 'cai-error', role: 'alert' });
  const saved = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, icon('bx-save'), integration ? m.common_save() : m.integrations_connect_sentry());
  const form = h('form', {},
    h('div', { class: 'int-token' },
      h('label', { class: 'cai-field' }, m.integrations_token_label(), token,
        h('span', { class: 'cai-field__hint' }, ...compose((link) => m.integrations_token_hint(link), { link: tokenLink }))),
      load),
    loadStatus,
    selfHosted,
    step2);
  append(step2,
    h('div', { class: 'int-grid' },
      h('label', { class: 'cai-field' }, m.integrations_organization(), org),
      h('label', { class: 'cai-field' }, m.integrations_sentry_project(), project)),
    h('div', { class: 'cai-field', role: 'group', 'aria-label': m.integrations_environments() }, m.integrations_environments(), envBox,
      h('span', { class: 'cai-field__hint' }, m.integrations_environments_hint())),
    h('h3', { class: 'kb-section-title' }, m.integrations_new_issue_title()),
    modeChoices,
    advanced,
    error,
    h('div', { class: 'kb-actions' }, save, saved));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    if (!org.value || !project.value) {
      error.textContent = m.integrations_missing_choice();
      return;
    }
    const mode = (form.querySelector('input[name="sentry-mode"]:checked') as HTMLInputElement | null)?.value;
    try {
      await client.configureSentry(projectId, {
        organization: org.value,
        project: project.value,
        baseUrl: baseUrl.value.trim() || DEFAULT_BASE_URL,
        environments: checkedEnvironments(),
        minLevel: level.value,
        dailyRunLimit: dailyLimit.value.trim() ? Math.max(1, Math.min(1000, Math.round(Number(dailyLimit.value)))) : null,
        ...(mode ? { mode } : {}),
        ...(secret.value ? { webhookSecret: secret.value } : {}),
        ...(token.value.trim() ? { apiToken: token.value.trim() } : {}),
      });
      saved.textContent = m.integrations_saved();
      setTimeout(rerender, 600);
    } catch (err) {
      error.textContent = message(err);
    }
  });
  if (integration?.hasApiToken) void loadOrganizations();

  const delivery = !integration ? null
    : integration.hasApiToken
      ? (integration.hasWebhookSecret ? m.integrations_delivery_poll_webhook() : m.integrations_delivery_poll())
      : integration.hasWebhookSecret
        ? m.integrations_delivery_webhook()
        : m.integrations_delivery_none();

  const reconcile = h('button', { type: 'button', class: 'cai-button', disabled: !integration?.hasApiToken }, icon('bx-sync'), m.integrations_reconcile_now());
  const reconcileStatus = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  reconcile.addEventListener('click', async () => {
    reconcile.disabled = true;
    try {
      const result = await client.reconcileSentry(projectId);
      reconcileStatus.textContent = m.integrations_reconciled({ count: result.checked, outcomes: Object.entries(result.outcomes).map(([k, v]) => outcomeText(k, v)).join(', ') || m.integrations_reconcile_nothing_new() });
      setTimeout(rerender, 1200);
    } catch (err) {
      reconcileStatus.textContent = message(err);
      reconcile.disabled = false;
    }
  });

  const list = h('ul', { class: 'kb-list' });
  for (const issue of issues) {
    const label = `${issue.shortId ? `${issue.shortId} · ` : ''}${issue.title}`;
    const row = h('li', { class: 'kb-row', style: issue.workItemId ? null : 'cursor:default' },
      h('div', { class: 'kb-icon kb-icon--sentry', 'aria-hidden': 'true' }, icon('bx-error-alt')),
      h('div', { class: 'kb-info' },
        h('p', { class: 'kb-title' }, issue.workItemId ? h('button', { type: 'button', class: 'kb-link', title: m.integrations_open_bug_card() }, label) : label),
        h('p', { class: 'kb-desc' }, issue.culprit ?? ''),
        h('div', { class: 'kb-badges' },
          h('span', { class: `kb-pill kb-pill--${issue.status === 'unresolved' ? 'red' : 'green'}` }, issue.status),
          issue.level ? h('span', { class: 'kb-pill kb-pill--gray' }, issue.level) : null,
          issue.recurrences ? h('span', { class: 'kb-pill kb-pill--yellow' }, icon('bx-revision'), m.integrations_recurred({ count: issue.recurrences })) : null,
          issue.release ? h('span', { class: 'kb-pill kb-pill--gray' }, m.integrations_release({ release: issue.release.slice(0, 16) })) : null,
          issue.suspectCommits.length ? h('span', { class: 'kb-pill kb-pill--indigo', title: issue.suspectCommits.map((c) => `${c.sha.slice(0, 8)} ${c.subject}`).join('\n') }, icon('bx-git-commit'), m.integrations_suspect_commits({ count: issue.suspectCommits.length })) : null)),
      h('div', { class: 'kb-meta' },
        h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.integrations_events()), h('span', { class: 'kb-meta__value' }, String(issue.eventCount))),
        h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.integrations_users()), h('span', { class: 'kb-meta__value' }, issue.userCount === null ? '—' : String(issue.userCount))),
        h('div', { class: 'kb-meta__item' }, h('span', { class: 'kb-meta__label' }, m.integrations_last_seen()), h('span', { class: 'kb-meta__value' }, issue.lastSeen ? timeAgo(issue.lastSeen) : '—'))),
      issue.permalink ? h('a', { href: issue.permalink, target: '_blank', rel: NEW_TAB_REL, class: 'cai-button cai-button--small', 'aria-label': m.integrations_open_in_sentry() }, icon('bx-link-external')) : null);
    if (issue.workItemId) {
      const open = () => deps.openWorkItem(issue.workItemId!);
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('a')) return;
        open();
      });
    }
    list.appendChild(row);
  }
  if (!issues.length) list.appendChild(h('li', { class: 'kb-row', style: 'cursor:default' }, h('div', { class: 'kb-info' }, h('p', { class: 'kb-title' }, m.integrations_no_issues_title()), h('p', { class: 'kb-desc' }, m.integrations_no_issues_text()))));

  // On or off here too, as on the card; a new connection is switched on by saving it.
  const switchError = h('p', { class: 'cai-error', role: 'alert' });
  const status = h('span', {}, integration ? statusPill(integration) : null);
  const toggle = integration ? sentrySwitch(client, projectId, integration, switchError, () => status.replaceChildren(statusPill(integration))) : null;

  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.integrations_settings_lead()),
    h('section', { class: 'int-card' },
      h('h2', {}, sentryLogo('int-card__mark'), 'Sentry', status, h('span', { class: 'kb-toolbar__spacer' }), toggle),
      switchError,
      h('p', { class: 'dash-muted', style: 'margin:0 0 12px' }, m.integrations_privacy_note()),
      delivery ? h('p', { class: 'int-delivery' }, icon('bx-time-five'), delivery) : null,
      form),
    h('section', { class: 'int-card' },
      h('h2', {}, icon('bx-list-ul'), m.integrations_linked_issues(), h('span', { class: 'kb-toolbar__spacer' }), reconcile),
      reconcileStatus,
      integration?.lastReconciledAt ? h('p', { class: 'dash-muted' }, ...compose((ago) => m.integrations_last_reconciled(ago), { ago: timeAgo(integration.lastReconciledAt) })) : null,
      list),
  );
}
