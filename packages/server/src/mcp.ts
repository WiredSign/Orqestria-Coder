import type { RoadmapRunAccess } from './roadmap/agentMcp.ts';
import { APPLICATION_MCP_NAME, type ApplicationAgentBroker } from './application/agentMcp.ts';
import type { ExpertAgentBroker, ExpertRunScope } from './workflow/expertMcp.ts';
import { capReached, type ProjectRunService } from './projectRun.ts';
import type { DynamicConfigBroker, DynamicConfigRunScope } from './workflow/dynamicConfigMcp.ts';
import { SCHEDULED_TASK_MCP_NAME, type ScheduledTaskAgentBroker } from './scheduledTaskAgentMcp.ts';
import { WORK_STATUS_MCP_NAME, type WorkStatusAgentBroker } from './workStatusAgentMcp.ts';
import { PHASE_RESULT_MCP_NAME, type PhaseResultBroker, type PhaseResultRunScope } from './workflow/resultMcp.ts';
/**
 * MCP servers per project (Integrations): the last list each CLI gave for the project, kept in
 * mcp_snapshots. snapshots() reads those rows and starts no listing, so the page opens at once;
 * refresh() asks the CLI again, when the person presses Refresh.
 *
 * An assignment (mcp_assignments) gives one listed server to one team agent of the same CLI, with
 * an instruction saying what the agent may do with it. assign() checks the server against the
 * last list, so a person can only hand out what the CLI showed for this project.
 *
 * A row keeps only what the page shows: the name, the kind, how the server connects, the host of
 * an http server and its status, plus where it applies in this project. The service copies those
 * fields by name, so nothing else a lister returns (a command, an argument, a token) is stored,
 * emitted or shown, whatever the lister was given.
 *
 * forRun() decides what one run of a team agent gets from the assignments: the servers it may use
 * (named in its prompt) and the overrides that keep the CLI from loading the others. Each server's
 * tool policy (mcpTools.ts) narrows it to the tools it allows, and a server it allows none of is
 * left out as if it were not assigned. Selected Claude and Antigravity definitions hold secrets,
 * so they travel only in the run request into private files, never a snapshot, event or prompt.
 * The built-in Context7 (context7.ts) goes into every team agent's run and every Cortex reply and
 * step (forCortex) on the CLIs it is on for; its key travels the same way, or in a Codex run's environment.
 * The built-in image tool (images/service.ts) goes next to it while it is available, with a token minted
 * for the run, which the caller releases when the run ends: into Claude Code and Codex runs as a server of
 * their own, into Antigravity runs through the bridge Orqestria set up in agy (images/agy.ts).
 *
 * Antigravity grants are the person's own settings and change without Orqestria knowing, so they are
 * read from the files each time they are used (the page, and the start of a run), not from the list.
 */
import { randomUUID } from 'node:crypto';
import { CLOUDFLARE_READ_TOOLS, isCloudflareServer, type CloudflareView } from './cloudflare.ts';
import { m } from '@orqestria/i18n';
import {
  adapters,
  antigravityGrants,
  claudeOwnServerScopes,
  claudeMcpAllowedTools,
  codexMcpAllowedTools,
  claudeServerDefinitions,
  claudeSettingsModel,
  codexMcpArgs,
  codexPluginServers,
  isCodexPluginKey,
  listMcp,
  type McpServerInfo,
  type McpStatus,
  type ProviderId,
} from '@orqestria/providers';
import type { Agent, AgentRegistry } from './agents.ts';
import { CONTEXT7_NAME, CONTEXT7_PROMPT_LINE, CONTEXT7_TOOLS, CONTEXT7_URL, type Context7Service } from './context7.ts';
import type { DBHubService } from './dbhub.ts';
import type { MediaAccess } from './media/access.ts';
import { MEDIA_NAME } from './media/tools.ts';
import type { DocumentService } from './documents/service.ts';
import { DOCUMENTS_NAME } from './documents/tools.ts';
import { isUniqueViolation, now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { RunMcp } from './execution/backend.ts';
import { imageToolNames } from './images/tools.ts';
import { IMAGES_NAME, type ImageRunAccess, type ImageRunScope, type ImageService } from './images/service.ts';
import type { KeyedMutex } from './locks.ts';
import { policyProjectId, type McpToolPolicies } from './mcpTools.ts';
import type { ProjectRegistry } from './projects.ts';
import { cliReadiness, type CliReadiness, type ProviderHealth, type ProviderHealthService } from './providerHealth.ts';
import type { SshAgentBroker } from './publish/ssh/agent.ts';
import type { PublishAgentBroker } from './publish/agent.ts';
import type { PublishRunScope } from './publish/agentAuthority.ts';
import { ROADMAP_MCP_NAME, type RoadmapAgentBroker, type RoadmapRunScope } from './roadmap/agentMcp.ts';
import { CATALOG_MCP_NAME, type CatalogAgentBroker, type CatalogRunScope } from './catalog/agentMcp.ts';
import type { BrowserRunScope, BrowserService } from './browser/service.ts';
import { ANTIGRAVITY_TOOL_NAME, antigravityRestrictedTools, antigravityServerDefinitions, type AntigravityRunServer } from './publish/ssh/agyDefinitions.ts';

export type AgentRunScope = CatalogRunScope & ExpertRunScope & DynamicConfigRunScope & PhaseResultRunScope & BrowserRunScope;

export interface McpRow extends McpServerInfo {
  /** Where the server is available to a run in this project; null when the server is off (Codex, Antigravity). */
  inProject: 'all' | 'this' | 'off' | null;
  /** Claude Code's own servers. */
  scope?: 'user' | 'local' | 'project';
  /** Antigravity: the tools granted (`'all'` or their names), null when none. */
  grant?: 'all' | string[] | null;
  /**
   * Codex: no run can switch the server off. Its name is not a bare TOML key, or a plugin brings it
   * whose id cannot be named in a `-c` key (codexCanSwitchOff).
   */
  cannotDisable?: true;
  /** Codex: the plugins (`<plugin>@<marketplace>`) that bring the server; a run switches it off with them, or inside them. */
  plugins?: string[];
}

export interface McpSnapshot {
  provider: ProviderId;
  /** Any unavailable state keeps the last known list without asking the CLI. */
  cli: CliReadiness;
  /** The last attempt to list; null when this CLI was never listed for the project. */
  checkedAt: string | null;
  servers: McpRow[];
  /** What went wrong in the last attempt; the servers are then the last good list, or a part of it. */
  error: string | null;
}

interface SnapshotRow {
  checked_at: string;
  servers: string;
  error: string | null;
}

export interface McpAssignment {
  id: string;
  projectId: string;
  provider: ProviderId;
  serverName: string;
  agentId: string;
  /** What the agent may do with the server; the person's own text, trimmed. */
  instruction: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface AssignmentRow {
  id: string;
  project_id: string;
  provider: ProviderId;
  server_name: string;
  agent_id: string;
  instruction: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface McpAssignInput {
  projectId: string;
  provider: ProviderId;
  serverName: string;
  agentId: string;
  instruction: string;
}

/** A server a run may use, with the person's instruction for it. */
export interface AssignedServer {
  name: string;
  /** The person's instruction; for a built-in server, Orqestria's own line (CONTEXT7_PROMPT_LINE, imagesPromptLine). */
  instruction: string;
  /**
   * The only tools the run may call, when that is not all of them: what the server's policy allows,
   * and for Antigravity also what it is granted.
   */
  tools?: string[];
  /** Host-owned registry effects, never discovered from an external server's readOnlyHint. */
  readOnlyTools?: string[];
  /** A built-in server (Context7, the image tool), which nobody assigned: its line is not the person's (withMcp). */
  builtin?: true;
}

/** Replace this broker's metadata on every grant, including rebinds; never widen its selected tool set. */
function withHostReadTools(run: RunMcp, server: AssignedServer): RunMcp {
  const reads = server.builtin ? (server.readOnlyTools ?? []).filter(tool => server.tools?.includes(tool)) : [];
  return { ...run, readOnlyTools: { ...run.readOnlyTools, [server.name]: reads } };
}

/** What one run gets: the servers its prompt names, the CLI's options for them, and what ends its image token. */
interface RunServers {
  servers: AssignedServer[];
  run?: RunMcp;
  release?: () => void;
  /** Native Codex servers may remain loaded outside the assigned prompt list. */
  nativeToolsUncertain?: true;
}

export interface McpServiceDeps {
  /** The project's run: a paid server whose cap it used up is left out of later runs (projectRun.ts capReached). */
  projectRun?: Pick<ProjectRunService, 'get'>;
  expert?: Pick<ExpertAgentBroker,'availableFor'|'runAccess'>;
  dynamicConfig?: Pick<DynamicConfigBroker,'availableFor'|'runAccess'>;
  phaseResult?: Pick<PhaseResultBroker, 'availableFor' | 'runAccess'>;
  scheduledTasks?: Pick<ScheduledTaskAgentBroker, 'availableFor' | 'runAccess'>;
  /** A Hub reply's view of the project's work (workStatusAgentMcp.ts), and its board actions on the person's request. */
  workStatus?: Pick<WorkStatusAgentBroker, 'availableFor' | 'runAccess'>;
  application?: Pick<ApplicationAgentBroker, 'availableFor' | 'runAccess'>;
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  agents: AgentRegistry;
  providers: ProviderHealthService;
  locks: KeyedMutex;
  /** The person's home, where the CLIs keep their config files. */
  home: string;
  /** Lists a CLI's MCP servers (tests replace it, so no test starts a CLI). */
  list?: typeof listMcp;
  /** Which tools of a server a run may call; without it every server keeps all of its tools. */
  policies?: Pick<McpToolPolicies, 'get' | 'allowedTools'>;
  /**
   * Gets every complete listing (no error) a refresh made, after it was stored, with when it started
   * (performance.now()): the installs keep their rows in step with it (McpInstallService.forgetMissing).
   * What it throws fails no refresh.
   */
  onListing?: (projectId: string, provider: ProviderId, listing: Awaited<ReturnType<typeof listMcp>>, startedAt: number) => void;
  /** The built-in Context7: which CLIs it is on for, its key, and Antigravity's setup. Without it no run gets Context7. */
  context7?: Pick<Context7Service, 'activeFor' | 'apiKey' | 'view'>;
  dbhub?: Pick<DBHubService, 'availableFor' | 'runAccess'>;
  /** The built-in image tool: which CLIs' runs it goes into, and a run's access to it. Without it no run gets the tool. */
  images?: Pick<ImageService, 'availableFor' | 'runAccess'>;
  documents?: Pick<DocumentService, 'availableFor' | 'runAccess'>;
  media?: Pick<MediaAccess, 'availableFor' | 'runAccess'>;
  /** Expiring project- and run-scoped server operations. Never carries an owner token or private SSH key. */
  ssh?: Pick<SshAgentBroker, 'availableFor' | 'runAccess'>;
  /** Project/work-item/run/attempt bound Roadmap capability; never the owner API token. */
  roadmap?: Pick<RoadmapAgentBroker, 'availableFor' | 'runAccess'>;
  /** Catalog access (packages and repository foundations), bound to the current task execution or chat reply. */
  catalog?: Pick<CatalogAgentBroker, 'availableFor' | 'runAccess'>;
  /** Provider-neutral hosting tools, bound to a live task or chat reply. */
  publishAgent?: Pick<PublishAgentBroker, 'availableFor' | 'runAccess'>;
  /** The agents' visible browser, with a token per run. Without it no run gets the browser. */
  browser?: Pick<BrowserService, 'availableFor' | 'runAccess'>;
}

/**
 * The environment variable a Codex run reads Context7's key from: the key is in the process's environment, never the
 * argv, and the adapter blanks the variable in the model's shell (codexDefinitions).
 */
const CONTEXT7_KEY_ENV = 'ORQESTRIA_CONTEXT7_KEY';

/** The built-in Context7 as a run's prompt names it; for Antigravity with the two tools it is granted. */
function context7Server(tools?: readonly string[]): AssignedServer {
  return { name: CONTEXT7_NAME, instruction: CONTEXT7_PROMPT_LINE, builtin: true, ...(tools ? { tools: [...tools] } : {}) };
}

/** Whether Antigravity's grants let a run call each of these tools of a server: the whole server, or each tool. */
function granted(grants: Record<string, 'all' | string[]>, server: string, tools: readonly string[]): boolean {
  const rules = own(grants, server);
  return rules === 'all' || (rules !== undefined && tools.every((tool) => rules.includes(tool)));
}

/** Context7 in a Claude run's private file: Claude Code's remote server entry, with the key as its bearer token. */
function claudeContext7(key: string | null): Record<string, unknown> {
  return { type: 'http', url: CONTEXT7_URL, ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}) }; // i18n-ignore: an HTTP header
}

/** Context7 defined for one Codex run: its URL, and the key in the process's environment under CONTEXT7_KEY_ENV. */
function codexContext7(key: string | null): Pick<RunMcp, 'define' | 'env'> {
  return {
    define: { [CONTEXT7_NAME]: { url: CONTEXT7_URL, ...(key ? { bearerTokenEnvVar: CONTEXT7_KEY_ENV } : {}) } },
    ...(key ? { env: { [CONTEXT7_KEY_ENV]: key } } : {}),
  };
}

const PROVIDERS = Object.keys(adapters) as ProviderId[];

/** How a message names a CLI. */
export const CLI_LABEL: Record<ProviderId, string> = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

const MAX_INSTRUCTION = 2000;

// Codex can only switch a server off under a key it can write bare in TOML.
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Claude's claude.ai connectors and plugin servers (only Claude has them) never reach an
 * Orqestria run: the isolated launch loads neither, so the snapshots leave them out and the page
 * lists only servers an agent can be given.
 */
const isListed = (server: Pick<McpServerInfo, 'kind'>): boolean => server.kind === 'own';

/** A server that a run can use: Claude checked it, or Codex and Antigravity have it switched on. */
const RUNNABLE = new Set<McpStatus>(['connected', 'on', 'on_signed_in']);

/** Why a Codex run has no overrides when its listing failed without saying why. */
const NO_CODEX_LIST = 'no Codex list';

/** What Codex loads at the start of a run: switched on, also when it still needs a sign-in or its flag could not be read. */
const CODEX_LOADS = new Set<McpStatus>(['on', 'on_signed_in', 'needs_sign_in', 'unknown']);

/**
 * The person's own Codex `context7` that the built-in uses as it is (C14b): one a run can use, and one
 * Codex lists as waiting for a sign-in. Codex says so of Context7's URL only because the server offers
 * OAuth; its tools work without signing in (measured with codex-cli 0.155.0 in the real-CLI check of the
 * built-in). A flag it could not read (`unknown`) or a server switched off is not used.
 */
const CODEX_OWN_CONTEXT7 = new Set<McpStatus>([...RUNNABLE, 'needs_sign_in']);

/**
 * One override of a Codex run: a server switched off, a server left only some tools, a plugin
 * switched off, or one server switched off inside a plugin that stays on.
 */
type CodexOverride =
  | { kind: 'off'; name: string }
  | { kind: 'tools'; name: string; tools: string[] }
  | { kind: 'plugin'; plugin: string }
  | { kind: 'pluginServer'; plugin: string; name: string };

/** The run's MCP options for these overrides; `disable` is always there, so a run that switches nothing off says so. */
function codexRunMcp(overrides: CodexOverride[]): RunMcp {
  const disable = overrides.flatMap((o) => (o.kind === 'off' ? [o.name] : []));
  const tools = overrides.flatMap((o) => (o.kind === 'tools' ? [[o.name, o.tools] as const] : []));
  const plugins = overrides.flatMap((o) => (o.kind === 'plugin' ? [o.plugin] : []));
  const inPlugins = new Map<string, string[]>();
  for (const o of overrides) if (o.kind === 'pluginServer') inPlugins.set(o.plugin, [...(inPlugins.get(o.plugin) ?? []), o.name]);
  return {
    disable,
    ...(tools.length ? { enabledTools: Object.fromEntries(tools) } : {}),
    ...(plugins.length ? { disablePlugins: plugins } : {}),
    ...(inPlugins.size ? { disablePluginServers: Object.fromEntries(inPlugins) } : {}),
  };
}

/** Codex: the plugins that bring each server, read from the plugin files in the person's home (codexPluginServers). */
function codexPluginsByServer(home: string): Map<string, string[]> {
  const byServer = new Map<string, string[]>();
  for (const [plugin, servers] of Object.entries(codexPluginServers(home))) {
    for (const name of servers) byServer.set(name, [...(byServer.get(name) ?? []), plugin]);
  }
  return byServer;
}

/**
 * Whether a Codex run can switch the server off: a server a plugin brings goes with its plugins (or
 * on its own inside them), so each of them must be a `-c` key; any other one is switched off by its
 * name, which must be a bare key.
 */
function codexCanSwitchOff(name: string, plugins: string[] | undefined): boolean {
  return plugins ? plugins.every(isCodexPluginKey) : BARE_KEY.test(name);
}

/** A key of the record itself, never one inherited from `Object.prototype` (a server may be named `constructor`). */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function cliState(health: ProviderHealth[], provider: ProviderId): McpSnapshot['cli'] {
  return cliReadiness(health, provider) ?? 'ok';
}

function assignmentOf(row: AssignmentRow): McpAssignment {
  return {
    id: row.id,
    projectId: row.project_id,
    provider: row.provider,
    serverName: row.server_name,
    agentId: row.agent_id,
    instruction: row.instruction,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The instruction as stored: trimmed, and 1 to 2,000 characters. */
function cleanInstruction(text: string): string {
  const instruction = text.trim();
  if (!instruction) throw new DomainError('validation_error', m.srv_mcp_instruction_required());
  if (instruction.length > MAX_INSTRUCTION) throw new DomainError('validation_error', m.srv_mcp_instruction_too_long());
  return instruction;
}

/**
 * The assigned server as the run gets it, or null when the run cannot use it (not listed, off, or no
 * Antigravity grant). `grant` is the grant as it is now, which only Antigravity looks at.
 */
function usableServer(row: McpRow | undefined, assignment: AssignmentRow, provider: ProviderId, grant: McpRow['grant']): AssignedServer | null {
  if (!row || !RUNNABLE.has(row.status) || row.inProject === 'off') return null;
  if (provider === 'antigravity' && !grant) return null;
  const partial = provider === 'antigravity' && Array.isArray(grant) ? { tools: [...grant] } : {};
  return { name: assignment.server_name, instruction: assignment.instruction, ...partial };
}

/**
 * A Claude run's `allow` entries for a server: its name for all of its tools, else `<server>/<tool>`
 * for each allowed one. A whole server is named with `_` for `/`, as Claude Code names it anyway, so
 * claudeToolId never reads the end of such a name as a tool.
 */
function claudeAllow(server: AssignedServer): string[] {
  return server.tools ? server.tools.map((tool) => `${server.name}/${tool}`) : [server.name.replaceAll('/', '_')];
}

function snapshotOf(provider: ProviderId, row: SnapshotRow | undefined, cli: McpSnapshot['cli']): McpSnapshot {
  return {
    provider,
    cli,
    checkedAt: row?.checked_at ?? null,
    servers: row ? JSON.parse(row.servers) as McpRow[] : [],
    error: row?.error ?? null,
  };
}

export class McpService {
  private readonly d: McpServiceDeps;
  /** Refreshes that are running, so a second request for the same list waits for the first one. */
  private readonly inflight = new Map<string, Promise<McpSnapshot>>();

  constructor(d: McpServiceDeps) {
    this.d = d;
  }

  cloudflare(projectId: string): CloudflareView {
    this.d.projects.get(projectId);
    const row = this.d.db.prepare('SELECT enabled FROM cloudflare_integrations WHERE project_id=?').get(projectId) as { enabled: number } | undefined;
    return { projectId, enabled: row?.enabled === 1 };
  }

  configureCloudflare(projectId: string, enabled: boolean, actor: string): CloudflareView {
    this.d.projects.get(projectId);
    transaction(this.d.db, () => {
      this.d.db.prepare('INSERT INTO cloudflare_integrations(project_id,enabled) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled').run(projectId, Number(enabled));
      this.d.events.append({ projectId, type: 'cloudflare.changed', payload: { enabled }, actor });
    });
    return this.cloudflare(projectId);
  }

  /** Includes shared CLI connections seen in other projects. Never reads OAuth credentials. */
  private cloudflareNames(provider: ProviderId): Set<string> {
    const rows = this.d.db.prepare('SELECT servers FROM mcp_snapshots WHERE provider=?').all(provider) as unknown as Array<{ servers: string }>;
    return new Set(rows.flatMap(row => (JSON.parse(row.servers) as McpRow[]).filter(isCloudflareServer).map(server => server.name)));
  }

  private cloudflareAllowed(projectId: string, provider: ProviderId, servers: AssignedServer[], mode: AgentRunScope['mode'] = 'read_only'): AssignedServer[] {
    const names = this.cloudflareNames(provider), enabled = this.cloudflare(projectId).enabled;
    return servers.flatMap(server => {
      if (!names.has(server.name) && !isCloudflareServer(server)) return [server];
      if (!enabled) return [];
      // execute accepts arbitrary API calls: a readOnlyHint cannot turn it into a read tool.
      if (mode !== 'read_only') return [server];
      const tools = CLOUDFLARE_READ_TOOLS.filter(tool => !server.tools || server.tools.includes(tool));
      return tools.length ? [{ ...server, tools }] : [];
    });
  }

  /** Cortex has no external-server assignment. Do not inherit a Cloudflare CLI connection. */
  private async withoutCloudflare(found: RunServers, cwd: string): Promise<RunServers> {
    const known = this.cloudflareNames('codex');
    if (!known.size) return found;
    const denied = () => new DomainError('conflict', m.srv_mcp_cloudflare_isolation_failed());
    const fresh = await this.freshServers(cwd);
    if ('reason' in fresh || !fresh.complete) throw denied();
    const names = fresh.servers.filter(server => CODEX_LOADS.has(server.status) && (known.has(server.name) || isCloudflareServer(server))).map(server => server.name);
    const plugins = codexPluginsByServer(this.d.home);
    const overrides: CodexOverride[] = [];
    for (const name of names) {
      if (!BARE_KEY.test(name)) throw denied();
      const ids = plugins.get(name);
      if (ids) {
        if (!ids.every(isCodexPluginKey)) throw denied();
        for (const plugin of ids) overrides.push({ kind: 'pluginServer', plugin, name });
      } else overrides.push({ kind: 'off', name });
    }
    if (!overrides.length) return found;
    const checked = await this.codexAccepts(cwd, overrides);
    if (!checked.complete || checked.accepted.length !== overrides.length || checked.listed.some(server => names.includes(server.name) && CODEX_LOADS.has(server.status))) throw denied();
    const extra = codexRunMcp(checked.accepted), run = found.run ?? {};
    return { ...found, run: { ...run, disable: [...new Set([...(run.disable ?? []), ...(extra.disable ?? [])])], disablePluginServers: { ...run.disablePluginServers, ...extra.disablePluginServers } } };
  }

  /** UI inventory only. No capability, CLI process, config write or credential is returned. */
  agentToolInventory(projectId: string, agentId: string, context: 'chat' | 'task', cortexProvider?: ProviderId): { agent: { id: string; name: string; provider: ProviderId }; integrations: Array<{ name: string; tools: string[] | null; mode: 'all' | 'read_only' | 'choose'; available: boolean }> } {
    const project = this.d.projects.get(projectId);
    const cortex = agentId === 'cortex' ? this.d.db.prepare("SELECT id FROM agents WHERE system = 'cortex'").get() as { id: string } | undefined : undefined;
    const stored = agentId === 'cortex' ? cortex ? this.d.agents.get(cortex.id) : undefined : this.d.agents.get(agentId);
    const agent = agentId === 'cortex' ? { id: 'cortex', name: stored?.name ?? 'Cortex', provider: cortexProvider ?? stored?.provider ?? 'claude-code' as const, system: 'cortex' } : stored!;
    const identity = { id: agent.id, name: agent.name, provider: agent.provider };
    if (agent.system) return { agent: identity, integrations: [] };
    const provider = agent.provider, listed = new Map((this.storedServers(projectId, provider) ?? []).map(row => [row.name, row]));
    const scopes = provider === 'claude-code' ? claudeOwnServerScopes(this.d.home, project.repoPath) : {};
    const grants = provider === 'antigravity' ? antigravityGrants(this.d.home) : {};
    const assigned = this.d.db.prepare('SELECT * FROM mcp_assignments WHERE project_id = ? AND agent_id = ? AND provider = ? ORDER BY created_at, rowid').all(projectId, agent.id, provider) as unknown as AssignmentRow[];
    const integrations = assigned.filter(row => ![ROADMAP_MCP_NAME, CATALOG_MCP_NAME, 'orqestria_publish'].includes(row.server_name)).map(row => {
      const policyProject = policyProjectId(provider, own(scopes, row.server_name)?.scope ?? null, projectId);
      const policy = this.d.policies?.get(provider, row.server_name, policyProject);
      let selected = usableServer(listed.get(row.server_name), row, provider, own(grants, row.server_name) ?? null);
      let narrowed = selected ? this.narrowed([selected], provider, () => policyProject) : [];
      narrowed = this.cloudflareAllowed(projectId, provider, narrowed, context === 'chat' ? 'read_only' : 'workspace_write');
      if (context === 'chat') narrowed = this.readOnlyServers(narrowed, provider, () => policyProject);
      if (context === 'chat' && provider === 'codex' && codexPluginsByServer(this.d.home).has(row.server_name)) narrowed = [];
      if (provider === 'claude-code') {
        const definitions = claudeServerDefinitions(this.d.home, project.repoPath, narrowed.map(server => server.name));
        narrowed = narrowed.filter(server => Object.hasOwn(definitions, server.name));
      } else if (provider === 'antigravity') narrowed = this.antigravityAssigned(narrowed, context === 'chat' ? 'read_only' : 'workspace_write').servers;
      selected = stored?.active && !this.d.agents.inactiveInProject(projectId).has(agent.id) ? narrowed[0] ?? null : null;
      return { name: row.server_name, tools: selected?.tools ?? (selected ? null : []), mode: context === 'chat' ? 'read_only' as const : policy?.mode ?? 'all' as const, available: Boolean(selected) };
    });
    return { agent: identity, integrations };
  }

  /**
   * What was stored for each CLI, with whether the CLI is usable. Never lists anything; the only thing
   * read again is the Antigravity grants (two small files), so the page agrees with what a run would get.
   */
  async snapshots(projectId: string): Promise<Record<ProviderId, McpSnapshot>> {
    this.d.projects.get(projectId);
    const health = await this.d.providers.get();
    return Object.fromEntries(PROVIDERS.map((provider) => [provider, this.current(projectId, provider, cliState(health, provider))])) as Record<ProviderId, McpSnapshot>;
  }

  /** Lists the CLI's servers again for the project and stores them; two calls at once share one listing. */
  refresh(projectId: string, provider: ProviderId, actor: string): Promise<McpSnapshot> {
    const key = `mcp:${projectId}:${provider}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const pending = this.d.locks.run(key, () => this.list(projectId, provider, actor)).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, pending);
    return pending;
  }

  private async list(projectId: string, provider: ProviderId, actor: string): Promise<McpSnapshot> {
    const project = this.d.projects.get(projectId);
    let cli = cliState(await this.d.providers.get(), provider);
    // An explicit refresh retries a failed check instead of serving its cached failure again.
    if (cli === 'check_failed') cli = cliState([await this.d.providers.probeOne(provider)], provider);
    const previous = snapshotOf(provider, this.stored(projectId, provider), cli);
    if (cli !== 'ok') return this.current(projectId, provider, cli);

    const startedAt = performance.now();
    const listing = await (this.d.list ?? listMcp)(adapters[provider], project.repoPath);
    const error = listing.error ?? null;
    // An error with nothing read (no CLI, a timeout, a changed format) must not wipe the list we had.
    const unreadable = error !== null && listing.servers.length === 0;
    const servers = unreadable ? previous.servers : this.rows(provider, listing.servers, project.repoPath);
    transaction(this.d.db, () => {
      this.d.db.prepare(`
        INSERT INTO mcp_snapshots (project_id, provider, checked_at, servers, error) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(project_id, provider) DO UPDATE SET checked_at = excluded.checked_at, servers = excluded.servers, error = excluded.error
      `).run(projectId, provider, listing.checkedAt, JSON.stringify(servers), error);
      this.d.events.append({ projectId, type: 'mcp.refreshed', payload: { provider, servers: servers.length, error }, actor });
    });
    if (error === null) {
      try {
        this.d.onListing?.(projectId, provider, listing, startedAt);
      } catch {
        // The list is stored; what Orqestria installed is checked against the next one again.
      }
    }
    return this.current(projectId, provider, cli);
  }

  /**
   * The stored snapshot of a CLI, with the Antigravity grants as they are now (the stored ones are
   * those of the last Refresh), and without Claude's connectors and plugin servers, also in lists
   * stored before they were left out.
   */
  private current(projectId: string, provider: ProviderId, cli: McpSnapshot['cli']): McpSnapshot {
    const stored = snapshotOf(provider, this.stored(projectId, provider), cli);
    const snapshot = { ...stored, servers: stored.servers.filter(isListed) };
    if (provider !== 'antigravity') return snapshot;
    const grants = antigravityGrants(this.d.home);
    return { ...snapshot, servers: snapshot.servers.map((row) => ({ ...row, grant: own(grants, row.name) ?? null })) };
  }

  /** The project's assignments, oldest first. */
  assignments(projectId: string): McpAssignment[] {
    this.d.projects.get(projectId);
    return (this.d.db.prepare('SELECT * FROM mcp_assignments WHERE project_id = ? ORDER BY created_at, rowid').all(projectId) as unknown as AssignmentRow[]).map(assignmentOf);
  }

  /** Gives a server from the project's last list to a team agent that runs on the same CLI. */
  assign(input: McpAssignInput, actor: string): McpAssignment {
    this.d.projects.get(input.projectId);
    const instruction = cleanInstruction(input.instruction);
    const agent = this.d.agents.get(input.agentId);
    if (agent.system) throw new DomainError('validation_error', m.srv_mcp_not_team_agent({ agent: agent.name }));
    if (!agent.active) throw new DomainError('validation_error', m.srv_mcp_agent_inactive({ agent: agent.name }));
    const label = CLI_LABEL[input.provider];
    if (agent.provider !== input.provider) throw new DomainError('validation_error', m.srv_mcp_agent_other_cli({ agent: agent.name, other: CLI_LABEL[agent.provider], cli: label }));
    this.assertAssignable(input.projectId, input.provider, input.serverName);

    const id = randomUUID();
    const timestamp = now();
    try {
      return transaction(this.d.db, () => {
        this.d.db.prepare(`
          INSERT INTO mcp_assignments (id, project_id, provider, server_name, agent_id, instruction, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.projectId, input.provider, input.serverName, agent.id, instruction, actor, timestamp, timestamp);
        const assignment = this.assignment(id);
        this.d.events.append({ projectId: input.projectId, type: 'mcp.assigned', payload: this.eventPayload(assignment), actor });
        return assignment;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('conflict', m.srv_mcp_assignment_exists({ agent: agent.name, server: input.serverName }));
      throw error;
    }
  }

  updateAssignment(id: string, instruction: string, actor: string): McpAssignment {
    const text = cleanInstruction(instruction);
    return transaction(this.d.db, () => {
      const current = this.assignment(id);
      this.d.db.prepare('UPDATE mcp_assignments SET instruction = ?, updated_at = ? WHERE id = ?').run(text, now(), id);
      const assignment = this.assignment(id);
      this.d.events.append({ projectId: current.projectId, type: 'mcp.assignment_updated', payload: this.eventPayload(assignment), actor });
      return assignment;
    });
  }

  removeAssignment(id: string, actor: string): void {
    transaction(this.d.db, () => {
      const current = this.assignment(id);
      this.d.db.prepare('DELETE FROM mcp_assignments WHERE id = ?').run(id);
      this.d.events.append({ projectId: current.projectId, type: 'mcp.unassigned', payload: this.eventPayload(current), actor });
    });
  }

  /** Explicit planning may add read-only docs; recovery staffing retains decision isolation. */
  async forLeadPlanning(agent: Agent, projectId: string, cwd: string, scope: AgentRunScope & { purpose: 'planning' | 'recovery' }): Promise<RunServers> {
    if (!scope.catalogChat?.leadTask || scope.mode !== 'read_only') throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
    let found = await this.forKnowledgeDecision(agent, projectId, cwd, scope);
    if (scope.purpose === 'planning') found = await this.withPlanningDocumentation(found, agent, projectId, cwd);
    return this.withCatalog(found, agent, projectId, cwd, scope, true);
  }

  /** Add only the documented read methods, preserving native definitions, restrictions and isolation. */
  private async withPlanningDocumentation(found: RunServers, agent: Agent, projectId: string, cwd: string): Promise<RunServers> {
    const provider = agent.provider;
    if (!this.context7On(provider)) return found;
    const project = this.d.projects.get(projectId);
    const scopes = provider === 'claude-code' ? claudeOwnServerScopes(this.d.home, project.repoPath) : {};
    const ownScope = own(scopes, CONTEXT7_NAME);
    if (ownScope?.offHere || (ownScope?.scope === 'project' && !ownScope.approvedHere)) return found;
    const policyProject = provider === 'claude-code' ? policyProjectId(provider, ownScope?.scope ?? null, projectId) : null;
    const policy = this.d.policies?.get(provider, CONTEXT7_NAME, policyProject) ?? null;
    const allowed = this.d.policies?.allowedTools(policy) ?? 'all';
    let tools: string[] = CONTEXT7_TOOLS.filter(tool => (allowed === 'all' || allowed.includes(tool)) && !policy?.tools.some(entry => entry.name === tool && entry.readOnly === false));
    if (provider === 'claude-code') tools = claudeMcpAllowedTools(this.d.home, project.repoPath, CONTEXT7_NAME, tools);
    if (provider === 'codex') tools = codexMcpAllowedTools(this.d.home, project.repoPath, CONTEXT7_NAME, tools);
    if (!tools.length) return found;
    const assignment = this.assignments(projectId).find(entry => entry.agentId === agent.id && entry.provider === provider && entry.serverName === CONTEXT7_NAME);
    const server: AssignedServer = assignment ? { name: CONTEXT7_NAME, tools, instruction: assignment.instruction } : context7Server(tools);
    const run = found.run ?? {};
    if (provider === 'claude-code') {
      const definitions = claudeServerDefinitions(this.d.home, project.repoPath, [CONTEXT7_NAME]);
      const definition = own(definitions, CONTEXT7_NAME) ?? claudeContext7(this.context7Key());
      return { ...found, servers: [...found.servers, server], run: { ...run,
        claude: { definitions: { ...run.claude?.definitions, [CONTEXT7_NAME]: definition }, model: run.claude?.model ?? null }, allow: [...(run.allow ?? []), ...claudeAllow(server)] } };
    }
    if (provider === 'antigravity') {
      try {
        const listing = await (this.d.list ?? listMcp)(adapters.antigravity, cwd);
        if (listing.error || !listing.servers.some(entry => entry.name === CONTEXT7_NAME && RUNNABLE.has(entry.status))) return found;
      } catch { return found; }
      const definition = antigravityServerDefinitions(this.d.home, [CONTEXT7_NAME])[CONTEXT7_NAME];
      if (!definition && tools.length !== CONTEXT7_TOOLS.length) return found;
      // Built-in setup already checked grants/off state; use an own definition when present.
      return { ...found, servers: [...found.servers, server], run: { ...run, requireIsolatedHome: true,
        antigravity: { ...run.antigravity, ...(definition ? { servers: { ...run.antigravity?.servers, [CONTEXT7_NAME]: { definition, tools } } } : { context7: true }) } } };
    }
    const fresh = await this.freshServers(cwd);
    if ('reason' in fresh || !fresh.complete) return found;
    const native = fresh.servers.find(entry => entry.name === CONTEXT7_NAME);
    if (native && (!CODEX_OWN_CONTEXT7.has(native.status) || codexPluginsByServer(this.d.home).has(CONTEXT7_NAME))) return found;
    const builtin = native ? undefined : codexContext7(this.context7Key());
    const docs: RunMcp = native
      ? { ...run, disable: run.disable?.filter(name => name !== CONTEXT7_NAME), enabledTools: { ...run.enabledTools, [CONTEXT7_NAME]: tools } }
      : { ...run, define: { ...run.define, ...builtin?.define },
        ...((run.env || builtin?.env) ? { env: { ...run.env, ...builtin?.env } } : {}),
        enabledTools: { ...run.enabledTools, [CONTEXT7_NAME]: tools } };
    // Decision isolation has already admitted these host-scoped definitions; docs add only Context7.
    const permittedServers = new Set([CONTEXT7_NAME, ...Object.keys(run.define ?? {})]);
    try {
      const verified = await (this.d.list ?? listMcp)(adapters.codex, cwd, { overrides: codexMcpArgs(docs) });
      if (verified.error !== undefined || verified.servers.some(entry => !permittedServers.has(entry.name) && entry.status !== 'off')
        || (native && !verified.servers.some(entry => entry.name === CONTEXT7_NAME && CODEX_OWN_CONTEXT7.has(entry.status)))) return found;
    } catch { return found; }
    return { ...found, servers: [...found.servers, server], run: docs };
  }

  /** A consultant gets only local self-method tools after strict decision isolation. */
  async forExpert(agent: Agent, projectId: string, cwd: string, scope: CatalogRunScope): Promise<RunServers> {
    if (!scope.catalogExpert || scope.mode !== 'read_only') throw new DomainError('conflict', m.srv_expert_failed());
    return this.withCatalog({ servers: [], run: await this.forDecision(agent.provider, cwd) }, agent, projectId, cwd, scope, true);
  }

  /** Isolated decisions can read exact project sources without inheriting external tools. */
  async forKnowledgeDecision(agent: Agent, projectId: string, cwd: string, scope: RoadmapRunScope): Promise<RunServers> {
    const run = await this.forDecision(agent.provider, cwd);
    return this.withRoadmap({ servers: [], run }, agent, projectId, cwd, { mode: scope.mode, owner: scope.owner, knowledgeChat: scope.knowledgeChat });
  }

  /** Recovery decisions receive their supplied context only, with every external MCP server disabled. */
  async forDecision(provider: ProviderId, cwd: string): Promise<RunMcp> {
    if (provider === 'claude-code') return { claude: { definitions: {}, model: null }, allow: [] };
    if (provider === 'antigravity') return { antigravity: { images: false, context7: false, servers: {} }, requireIsolatedHome: true };
    const unavailable = () => new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
    const fresh = await this.freshServers(cwd);
    if ('reason' in fresh || !fresh.complete) throw unavailable();
    const plugins = codexPluginsByServer(this.d.home);
    const overrides: CodexOverride[] = [];
    for (const server of fresh.servers) {
      if (server.status === 'off') continue;
      const owners = plugins.get(server.name);
      if (owners) {
        if (!owners.every(isCodexPluginKey)) throw unavailable();
        for (const id of owners) if (!overrides.some((override) => override.kind === 'plugin' && override.plugin === id)) overrides.push({ kind: 'plugin', plugin: id });
      } else {
        if (!BARE_KEY.test(server.name) || server.kind === 'plugin') throw unavailable();
        overrides.push({ kind: 'off', name: server.name });
      }
    }
    const checked = await this.codexAccepts(cwd, overrides);
    if (checked.accepted.length !== overrides.length) throw unavailable();
    const run = codexRunMcp(checked.accepted);
    // codexAccepts tolerates a partial listing for ordinary runs. A decision cannot: verify
    // the exact final arguments with a complete list and reject any server still enabled.
    try {
      const verified = await (this.d.list ?? listMcp)(adapters.codex, cwd, { overrides: codexMcpArgs(run) });
      if (verified.error !== undefined || verified.servers.some((server) => server.status !== 'off')) throw unavailable();
    } catch { throw unavailable(); }
    return run;
  }

  /**
   * What a run of this team agent gets, for the CLI it runs on now (`agent.provider` after the work
   * item's own choice): the assigned servers it can use, and the overrides that keep the CLI from
   * loading the others. Assignments that no longer work (the server is gone or off, no grant, a
   * definition missing, the agent now runs on another CLI) are left out, never an error.
   * Cortex gets nothing here (its replies and steps get Context7 through forCortex). A read-only
   * Claude run gets the same servers as one that writes: it stays in plan mode, where an allowed tool
   * runs only if the server marks it read-only and the others are refused (claude 2.1.289,
   * 2026-10-19), and its prompt says so (withMcp).
   * Antigravity's grants and selected definitions are read now, not taken from the last Refresh.
   * Read-only runs additionally keep only listed tools explicitly marked read-only; missing mode
   * gets the same restriction. Native deny/ask rules are never widened in the private run home.
   * Codex is asked for its servers again (codexRun).
   * A server's tool policy narrows what the run may call (narrowed): Claude allows those tools only,
   * Codex enables only them, and the prompt names them for every CLI.
   *
   * The built-in Context7 comes last, while it is on for the CLI (context7On), unless the agent has
   * an own server named context7 assigned on it that this run can use (Claude: it has a definition;
   * Codex: the fresh list shows it usable; Antigravity: listed and granted): that assignment, its
   * definition and its instruction, is what the run gets; a stale one does not keep the built-in
   * out. Claude gets it in the run file (so a run with nothing else assigned has one too, and no
   * --safe-mode), Codex as a definition of its own (codexRun), Antigravity in its private home,
   * once Orqestria has set it up and while native permission rules permit both tools (context7On).
   *
   * With a `scope` (the run's owner and mode), the built-in image tool comes after it while it is
   * available (ImageService.runAccess), with a token minted for this run: in Claude's run file as a
   * bearer header, in Codex's environment beside Context7's key, also when Codex could not be asked for
   * its list: unlike context7, the name is Orqestria's own. Antigravity gets it once Orqestria has set its
   * bridge up there and while agy grants the tools the run is told of: the address and the token in agy's
   * environment, which the bridge reads. The caller calls `release` when the run ends.
   */
  async forRun(projectId: string, agent: Agent, cwd: string, scope?: AgentRunScope): Promise<RunServers> {
    if (agent.system) return { servers: [] };
    const project = this.d.projects.get(projectId);
    const { provider } = agent;
    const listed = new Map((this.storedServers(projectId, provider) ?? []).map((row) => [row.name, row]));
    const grants = provider === 'antigravity' ? antigravityGrants(this.d.home) : {};
    const assigned = this.d.db.prepare('SELECT * FROM mcp_assignments WHERE project_id = ? AND agent_id = ? AND provider = ? ORDER BY created_at, rowid').all(projectId, agent.id, provider) as unknown as AssignmentRow[];
    const projectRun = this.d.projectRun?.get(projectId);
    const usable = assigned.filter(row => !(projectRun && capReached(projectRun, row.server_name))).filter(row => ![ROADMAP_MCP_NAME, CATALOG_MCP_NAME, DOCUMENTS_NAME, MEDIA_NAME, SCHEDULED_TASK_MCP_NAME, WORK_STATUS_MCP_NAME, APPLICATION_MCP_NAME, PHASE_RESULT_MCP_NAME, 'orqestria_publish'].includes(row.server_name)).flatMap((row) => usableServer(listed.get(row.server_name), row, provider, own(grants, row.server_name) ?? null) ?? []);
    const scopedChat = scope?.mode === 'read_only' && ((Boolean(this.d.publishAgent?.availableFor(provider) || this.d.scheduledTasks?.availableFor(provider) || this.d.workStatus?.availableFor(provider) || this.d.application?.availableFor(provider)) && scope.publish?.kind === 'chat' && Boolean(scope.publish.userMessageId)) || (Boolean(this.d.documents?.availableFor(provider) || this.d.media?.availableFor(provider)) && scope.roadmap?.role !== 'reviewer'));
    const context7On = this.context7On(provider, grants);
    // The built-in yields only to an own context7 this run can use, never to a stale or unusable assignment.
    const usesOwn = (servers: AssignedServer[]) => servers.some((s) => s.name === CONTEXT7_NAME);

    if (provider === 'claude-code') {
      // A local-scope or .mcp.json server's policy belongs to this project; the scope is read from the config files, as the definitions are.
      const scopes = claudeOwnServerScopes(this.d.home, project.repoPath);
      const policyProject = (name: string) => policyProjectId(provider, own(scopes, name)?.scope ?? null, projectId);
      const narrowed = this.cloudflareAllowed(projectId, provider, this.narrowed(usable, provider, policyProject), scope?.mode);
      const servers = scopedChat ? this.readOnlyServers(narrowed, provider, policyProject) : narrowed;
      // The definitions come from the config files; local scope is keyed by the repository, not by the run's directory.
      const definitions = claudeServerDefinitions(this.d.home, project.repoPath, servers.map((s) => s.name));
      const loadable = servers.filter((s) => Object.hasOwn(definitions, s.name));
      if (context7On && !usesOwn(loadable)) {
        definitions[CONTEXT7_NAME] = claudeContext7(this.context7Key());
        loadable.push(context7Server(scopedChat ? CONTEXT7_TOOLS : undefined));
      }
      const found: RunServers = loadable.length
        ? { servers: loadable, run: { claude: { definitions, model: claudeSettingsModel(this.d.home) }, allow: loadable.flatMap(claudeAllow) } }
        : { servers: [] };
      return this.withBrowser(this.withCatalog(this.withPublish(this.withRoadmap(this.withSsh(this.withImages(found, provider, this.imageAccess(agent, projectId, cwd, scope)), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, scope);
    }
    const narrowed = this.cloudflareAllowed(projectId, provider, this.narrowed(usable, provider, () => null), scope?.mode);
    const servers = scopedChat ? this.readOnlyServers(narrowed, provider, () => null).filter(server => provider !== 'codex' || !codexPluginsByServer(this.d.home).has(server.name)) : narrowed;
    if (provider === 'codex') {
      const found = await this.codexRun(projectId, agent, cwd, servers, context7On);
      // Minted once the list is in: nothing between here and the caller can fail and leave the token behind.
      return this.withBrowser(this.withCatalog(this.withPublish(this.withRoadmap(this.withSsh(this.withImages(found, provider, this.imageAccess(agent, projectId, cwd, scope)), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, scope);
    }
    const found = this.antigravityAssigned(servers, scope?.mode ?? 'read_only');
    // A missing, disabled or policy-blocked own definition cannot hide working built-in docs.
    if (context7On && !usesOwn(found.servers)) found.servers.push(context7Server(CONTEXT7_TOOLS));
    return this.antigravityBuiltins(this.withBrowser(this.withCatalog(this.withPublish(this.withRoadmap(this.withSsh(this.withImages(found, provider, this.imageAccess(agent, projectId, cwd, scope, grants)), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, cwd, scope), agent, projectId, scope));
  }

  /**
   * What a Cortex run gets (a reply, or a work-item step it leads or reviews): the built-in Context7
   * alone, while it is on for the CLI, and no server of the person's switched off (Cortex keeps
   * everything its CLI loads, and its prompt does not tell it otherwise: withMcp's `cortex`). Claude
   * gets it in a run file of its own, Antigravity only by name once it is set up there and granted, and Codex as a
   * definition when one fresh list in the run's directory shows Codex has no context7 of its own (the
   * person's own one, usable or waiting for a sign-in it does not need, is used as it is). A list that fails, or that it could not read in full,
   * gives Codex no definition. Nothing it meets fails the run.
   *
   * With `images` (Cortex as it runs, and the run's owner and mode), the image tool comes next to it as
   * in forRun, also while Context7 is off (Codex is then asked for no list); the caller calls `release`
   * when the run ends.
   */
  async forCortex(projectId: string, provider: ProviderId, cwd: string, images?: { agent: Agent; scope: AgentRunScope }): Promise<RunServers> {
    const scopedChat = images?.scope.mode === 'read_only' && ((Boolean(this.d.publishAgent?.availableFor(provider) || this.d.scheduledTasks?.availableFor(provider) || this.d.workStatus?.availableFor(provider) || this.d.application?.availableFor(provider)) && images.scope.publish?.kind === 'chat' && Boolean(images.scope.publish.userMessageId)) || (Boolean(this.d.documents?.availableFor(provider) || this.d.media?.availableFor(provider)) && images.scope.roadmap?.role !== 'reviewer'));
    // Cortex normally retains native Codex tools. The scoped external exception cannot inherit that broad authority.
    const base = scopedChat && provider === 'codex' ? await this.forDecision(provider, cwd) : undefined;
    let found: RunServers = this.context7On(provider) && !base ? await this.cortexContext7(provider, cwd) : { servers: [], ...(base ? { run: base } : {}) };
    if (provider === 'codex') found = await this.withoutCloudflare(found, cwd);
    if (scopedChat && provider === 'claude-code' && found.run) {
      found.servers = found.servers.map(server => server.name === CONTEXT7_NAME ? context7Server(CONTEXT7_TOOLS) : server);
      found.run.allow = found.servers.flatMap(claudeAllow);
    }
    const result = images ? this.withBrowser(this.withCatalog(this.withPublish(this.withRoadmap(this.withSsh(this.withImages(found, provider, this.imageAccess(images.agent, projectId, cwd, images.scope)), images.agent, projectId, cwd, images.scope), images.agent, projectId, cwd, images.scope), images.agent, projectId, cwd, images.scope), images.agent, projectId, cwd, images.scope), images.agent, projectId, images.scope) : found;
    return provider === 'antigravity' ? this.antigravityBuiltins(result) : result;
  }

  /** Only assignments already intersected with current native grants and the person's tool policy. */
  private antigravityAssigned(servers: AssignedServer[], mode: ImageRunScope['mode']): RunServers {
    const names = servers.map(server => server.name);
    const definitions = antigravityServerDefinitions(this.d.home, names);
    const restrictions = antigravityRestrictedTools(this.d.home, names);
    const selected: Record<string, AntigravityRunServer> = Object.create(null);
    const loaded: AssignedServer[] = []; const unavailable: string[] = [];
    for (const server of servers) {
      const definition = own(definitions, server.name);
      const denied = own(restrictions, server.name);
      const policy = this.d.policies?.get('antigravity', server.name, null);
      let tools: 'all' | string[] = server.tools ? server.tools.filter(tool => ANTIGRAVITY_TOOL_NAME.test(tool)) : 'all';
      if (mode === 'read_only') {
        const reads = policy?.tools.filter(tool => tool.readOnly === true && ANTIGRAVITY_TOOL_NAME.test(tool.name)).map(tool => tool.name) ?? [];
        tools = tools === 'all' ? reads : tools.filter(tool => reads.includes(tool));
      }
      if (denied) {
        if (denied === 'all') tools = [];
        else {
          if (tools === 'all') tools = policy?.tools.map(tool => tool.name).filter(tool => ANTIGRAVITY_TOOL_NAME.test(tool)) ?? [];
          tools = tools.filter(tool => !denied.includes(tool));
        }
      }
      if (!definition || (tools !== 'all' && (!tools.length || tools.length > 1024))) { unavailable.push(server.name); continue; }
      selected[server.name] = { definition, tools };
      loaded.push({ ...server, ...(tools === 'all' ? {} : { tools }) });
    }
    return { servers: loaded, ...(loaded.length || unavailable.length ? { run: {
      ...(loaded.length ? { antigravity: { servers: selected } } : {}),
      ...(unavailable.length ? { unavailableAntigravityServers: unavailable } : {}),
    } } : {}) };
  }

  /** Fixed built-ins join the selected connections. SSH is added only by its scoped backend helper. */
  private antigravityBuiltins(found: RunServers): RunServers {
    const builtins: { images?: boolean; context7?: boolean } = {};
    for (const server of found.servers) {
      if (!server.builtin) continue;
      if (server.name === IMAGES_NAME) builtins.images = true;
      else if (server.name === CONTEXT7_NAME) builtins.context7 = true;
    }
    const unavailableAntigravityServers = found.run?.unavailableAntigravityServers?.filter(name => !found.servers.some(server => server.builtin && server.name === name));
    if (!Object.keys(builtins).length && unavailableAntigravityServers === undefined) return found;
    const { unavailableAntigravityServers: _unavailable, ...run } = found.run ?? {};
    return { ...found, run: {
      ...run,
      ...(Object.keys(builtins).length ? { antigravity: { ...run.antigravity, ...builtins } } : {}),
      ...(unavailableAntigravityServers?.length ? { unavailableAntigravityServers } : {}),
    } };
  }

  /** Whether a built-in server goes into this CLI's runs now: Context7 (context7On) or the image tool (ImageService.availableFor). */
  builtinsOn(provider: ProviderId, _projectId?: string): boolean {
    if (this.d.documents?.availableFor(provider) || this.d.media?.availableFor(provider) || this.d.scheduledTasks?.availableFor(provider) || this.d.workStatus?.availableFor(provider) || this.d.application?.availableFor(provider) || this.d.browser?.availableFor(provider)) return true;
    if (provider === 'codex' && this.cloudflareNames(provider).size > 0) return true;
    return (this.d.dbhub?.availableFor(provider, _projectId) ?? false) || (this.d.expert?.availableFor(provider) ?? false) || (this.d.dynamicConfig?.availableFor(provider) ?? false) || (this.d.phaseResult?.availableFor(provider) ?? false) || this.context7On(provider) || (this.d.images?.availableFor(provider) ?? false) || (this.d.ssh?.availableFor(provider) ?? false) || (this.d.roadmap?.availableFor(provider) ?? false) || (this.d.publishAgent?.availableFor(provider) ?? false) || (this.d.catalog?.availableFor(provider) ?? false);
  }

  /** Context7 for a Cortex run on a CLI it is on for (forCortex). */
  private async cortexContext7(provider: ProviderId, cwd: string): Promise<RunServers> {
    if (provider === 'antigravity') return { servers: [context7Server(CONTEXT7_TOOLS)] };
    if (provider === 'claude-code') {
      return {
        servers: [context7Server()],
        run: { claude: { definitions: { [CONTEXT7_NAME]: claudeContext7(this.context7Key()) }, model: claudeSettingsModel(this.d.home) }, allow: [CONTEXT7_NAME] },
      };
    }
    const fresh = await this.freshServers(cwd);
    if ('reason' in fresh) return { servers: [] };
    const theirs = fresh.servers.find((s) => s.name === CONTEXT7_NAME);
    if (theirs) return CODEX_OWN_CONTEXT7.has(theirs.status) ? { servers: [context7Server()] } : { servers: [] };
    if (!fresh.complete) return { servers: [] };
    return { servers: [context7Server()], run: codexContext7(this.context7Key()) };
  }

  /**
   * Whether the built-in Context7 goes into this CLI's runs now: its switch and the CLI's tick are on,
   * and, for Antigravity, Orqestria has set it up there and agy grants both of its tools now (agy ends
   * a run at a call it has no grant for, and the person can take a rule out by hand while the setup
   * still says ready). `grants` are Antigravity's as the caller read them; without them they are read
   * here. Anything it cannot read counts as off: Context7 never fails a run. A Cortex run asks first
   * (builtinsOn), so while no built-in is on it starts as it always did.
   */
  context7On(provider: ProviderId, grants?: Record<string, 'all' | string[]>): boolean {
    const context7 = this.d.context7;
    if (!context7) return false;
    try {
      if (!context7.activeFor(provider)) return false;
      if (provider !== 'antigravity') return true;
      const restriction = antigravityRestrictedTools(this.d.home, [CONTEXT7_NAME])[CONTEXT7_NAME];
      if (restriction === 'all' || restriction?.some(tool => CONTEXT7_TOOLS.includes(tool as typeof CONTEXT7_TOOLS[number]))) return false;
      return context7.view().antigravity.state === 'ready' && granted(grants ?? antigravityGrants(this.d.home), CONTEXT7_NAME, CONTEXT7_TOOLS);
    } catch {
      return false;
    }
  }

  /** Context7's key for a run, or null (none set, or it cannot be read). */
  private context7Key(): string | null {
    try {
      return this.d.context7?.apiKey() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The image tool for one run, with a token minted for it; null without a scope, or while the tool goes
   * into no run of the agent's CLI. On Antigravity also while agy does not grant each tool the run would be
   * told of (`grants` as the caller read them, else read here): a call without a grant ends the run, and
   * the person can take a rule out by hand while the setup still says ready.
   */
  private imageAccess(agent: Agent, projectId: string, cwd: string, scope: ImageRunScope | undefined, grants?: Record<string, 'all' | string[]>): ImageRunAccess | null {
    if (!scope || !this.d.images) return null;
    if (agent.provider === 'antigravity' && !granted(grants ?? antigravityGrants(this.d.home), IMAGES_NAME, imageToolNames(scope.mode))) return null;
    return this.d.images.runAccess(agent, projectId, cwd, scope);
  }

  /**
   * The run with the image tool added to what it has, key by key, so Context7's definition and key
   * stay: Claude gets its definition in the run file and allowed, Codex its definition and the token
   * in its environment, Antigravity the address and the token in its environment (for the bridge agy
   * starts) and a turn long enough for a call that takes minutes, and each the run's own folder to read
   * from the start. The tool is Orqestria's own, so a
   * server of the same name the agent was given (the bridge in agy's list) is not named twice. Without
   * the tool the run is as it was.
   */
  private withImages(found: RunServers, provider: ProviderId, access: ImageRunAccess | null): RunServers {
    if (!access) return found;
    const run = found.run ?? {};
    const withTool: RunMcp = provider === 'claude-code'
      ? {
        ...run,
        claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude ? run.claude.model : claudeSettingsModel(this.d.home) },
        allow: [...(run.allow ?? []), ...claudeAllow(access.server)],
      }
      : provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, env: { ...run.env, ...access.antigravity.env }, ...(access.antigravity.turnTimeoutSec ? { turnTimeoutSec: access.antigravity.turnTimeoutSec } : {}) };
    withTool.readDirs = [...(run.readDirs ?? []), ...access.readDirs];
    return { ...found, servers: [...found.servers.filter((s) => s.name !== access.server.name), access.server], run: withTool, release: access.release };
  }

  /**
   * The browser joins a Claude, Codex or Antigravity run next to what it has: Claude gets its definition
   * in the run file, allowed, and a tool timeout long enough for a wait; Codex its definition and the
   * token in its environment; Antigravity its scoped server definition in the isolated home. Its release
   * closes the run's tabs, then the rest.
   */
  private withBrowser(found: RunServers, agent: Agent, projectId: string, scope?: BrowserRunScope): RunServers {
    if (!scope || !this.d.browser) return found;
    let access;
    try { access = this.d.browser.runAccess(agent, projectId, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude ? run.claude.model : claudeSettingsModel(this.d.home) },
        allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true, turnTimeoutSec: Math.max(run.turnTimeoutSec ?? 0, 1860) };
    return { ...found, servers: [...found.servers.filter((server) => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /** Compose capabilities and revocation, preserving the existing image and documentation tools. */
  private withSsh(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: ImageRunScope): RunServers {
    if (!scope || !this.d.ssh) return found;
    let access;
    try { access = this.d.ssh.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude ? run.claude.model : claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, env: { ...run.env, ...access.antigravity.env } };
    return { ...found, servers: [...found.servers.filter((server) => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /** The scoped Roadmap joins each provider's private run config and shares its release lifetime. */
  private withRoadmap(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: RoadmapRunScope): RunServers {
    if (!scope || !this.d.roadmap) return found;
    let access;
    try { access = this.d.roadmap.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude ? run.claude.model : claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true };
    return { ...found, servers: [...found.servers.filter(server => server.name !== access.server.name), access.server], run: withHostReadTools(withTool, access.server),
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /** Host-owned capabilities share the exact run's release lifetime and private provider config. */
  private withDynamic(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: AgentRunScope): RunServers {
    if (!scope) return found;
    for (const broker of [this.d.expert, this.d.dynamicConfig, this.d.phaseResult, this.d.dbhub, this.d.scheduledTasks, this.d.workStatus, this.d.application]) {
      if (!broker) continue;
      let access;
      try { access = broker === this.d.application ? this.d.application.runAccess(agent, projectId, cwd, scope, found.servers.filter(server => server.builtin && server.tools?.length).map(server => ({ server: server.name, tools: server.tools! }))) : broker.runAccess(agent, projectId, cwd, scope); }
      catch (error) { found.release?.(); throw error; }
      if (!access) continue;
      if (agent.provider === 'antigravity') {
        const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
        if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); continue; }
      }
      const previous = found;
      const scopedExternalOperations = 'scopedExternalOperations' in access && access.scopedExternalOperations;
      if (scopedExternalOperations && found.nativeToolsUncertain) {
        access.release(); found.release?.(); throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
      }
      const run = found.run ?? {};
      const compose = (configuration: RunMcp, grant: RoadmapRunAccess): RunMcp => {
        const env = 'claudeEnv' in grant ? grant.claudeEnv as Record<string, string> : {};
        const grantTimeoutSec = 'turnTimeoutSec' in grant && typeof grant.turnTimeoutSec === 'number' ? grant.turnTimeoutSec : 0;
        const turnTimeoutSec = Math.max(configuration.turnTimeoutSec ?? 0, grantTimeoutSec);
        const composed: RunMcp = agent.provider === 'claude-code'
          ? { ...configuration, env: { ...configuration.env, ...env }, claude: { definitions: { ...configuration.claude?.definitions, [grant.server.name]: grant.claude }, model: configuration.claude ? configuration.claude.model : claudeSettingsModel(this.d.home) }, allow: [...new Set([...(configuration.allow ?? []), ...claudeAllow(grant.server)])] }
          : agent.provider === 'codex'
            ? { ...configuration, define: { ...configuration.define, ...grant.codex.define }, env: { ...configuration.env, ...grant.codex.env } }
            : { ...configuration, antigravity: { ...configuration.antigravity, servers: { ...configuration.antigravity?.servers, ...grant.antigravity.servers } }, requireIsolatedHome: true, ...(turnTimeoutSec > 0 ? { turnTimeoutSec } : {}) };
        if (scopedExternalOperations) composed.scopedExternalOperations = true;
        return withHostReadTools(composed, grant.server);
      };
      const granted: RoadmapRunAccess = access;
      let current: RoadmapRunAccess = granted, released = false;
      const withTool = compose(run, granted);
      if (granted.bindExecution) {
        withTool.bindExecution = (executionId, configuration) => {
          if (released) throw new DomainError('unauthorized', m.srv_core_unauthorized());
          const base = run.bindExecution?.(executionId, configuration) ?? configuration;
          current.release();
          try { current = granted.bindExecution!(executionId); return compose(base, current); }
          catch (error) { current.release(); previous.release?.(); throw error; }
        };
      }
      found = { ...found, servers: [...found.servers.filter(s => s.name !== granted.server.name), granted.server], run: withTool,
        release: () => { released = true; try { current.release(); } finally { previous.release?.(); } } };
    }
    return found;
  }

  /** The scoped catalog joins each provider's private run config and shares its release lifetime. */
  private withCatalog(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: AgentRunScope, catalogOnly = false): RunServers {
    if (!catalogOnly) {
      found = this.withDocuments(found, agent, projectId, cwd, scope);
      found = this.withMedia(found, agent, projectId, cwd, scope);
      found = this.withDynamic(found, agent, projectId, cwd, scope);
    }
    if (!scope || !this.d.catalog) return found;
    let access;
    try { access = this.d.catalog.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude ? run.claude.model : claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true };
    return { ...found, servers: [...found.servers.filter(server => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /** Document writes stay in the host-owned workspace even when a chat cannot edit project files. */
  private withDocuments(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: AgentRunScope): RunServers {
    if (!scope || !this.d.documents) return found;
    let access;
    try { access = this.d.documents.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    if (access.scopedExternalOperations && found.nativeToolsUncertain) {
      access.release(); found.release?.(); throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude?.model ?? claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true };
    if (access.scopedExternalOperations) withTool.scopedExternalOperations = true;
    if (agent.provider === 'antigravity' && scope.roadmap?.role !== 'reviewer') withTool.turnTimeoutSec = Math.max(withTool.turnTimeoutSec ?? 0, 900);
    return { ...found, servers: [...found.servers.filter(server => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  private withMedia(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: AgentRunScope): RunServers {
    if (!scope || !this.d.media) return found;
    let access;
    try { access = this.d.media.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    if (access.scopedExternalOperations && found.nativeToolsUncertain) {
      access.release(); found.release?.(); throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude?.model ?? claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true };
    if (access.scopedExternalOperations) withTool.scopedExternalOperations = true;
    if (agent.provider === 'antigravity' && scope.roadmap?.role !== 'reviewer') withTool.turnTimeoutSec = Math.max(withTool.turnTimeoutSec ?? 0, 1900);
    return { ...found, servers: [...found.servers.filter(server => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /** Trusted brokers can request the native read-only/external-operation exception. */
  private withPublish(found: RunServers, agent: Agent, projectId: string, cwd: string, scope?: PublishRunScope): RunServers {
    if (!scope || !this.d.publishAgent) return found;
    let access;
    try { access = this.d.publishAgent.runAccess(agent, projectId, cwd, scope); }
    catch (error) { found.release?.(); throw error; }
    if (!access) return found;
    if (agent.provider === 'antigravity') {
      const denied = antigravityRestrictedTools(this.d.home, [access.server.name])[access.server.name];
      if (denied === 'all' || denied?.some(tool => access.server.tools?.includes(tool))) { access.release(); return found; }
    }
    const scoped = scope.mode === 'read_only' && access.scopedExternalOperations === true;
    if (scoped && found.nativeToolsUncertain) {
      access.release(); found.release?.();
      throw new DomainError('conflict', m.srv_mcp_decision_tools_unavailable());
    }
    const run = found.run ?? {};
    const withTool: RunMcp = agent.provider === 'claude-code'
      ? { ...run, claude: { definitions: { ...run.claude?.definitions, [access.server.name]: access.claude }, model: run.claude?.model ?? claudeSettingsModel(this.d.home) }, allow: [...(run.allow ?? []), ...claudeAllow(access.server)] }
      : agent.provider === 'codex'
        ? { ...run, define: { ...run.define, ...access.codex.define }, env: { ...run.env, ...access.codex.env } }
        : { ...run, antigravity: { ...run.antigravity, servers: { ...run.antigravity?.servers, ...access.antigravity.servers } }, requireIsolatedHome: true };
    if (scoped) withTool.scopedExternalOperations = true;
    return { ...found, servers: [...found.servers.filter(server => server.name !== access.server.name), access.server], run: withTool,
      release: () => { try { access.release(); } finally { found.release?.(); } } };
  }

  /**
   * A Codex run: the usable assigned servers, and the servers to switch off, those loaded at the
   * start of a run except the assigned ones. Codex is asked again, in the run's own directory: a
   * stored list can name a server removed since, and Codex refuses to start when told to switch off a
   * server it does not know. What the answer shows off, or does not list, is no longer offered in the
   * prompt either. A server a policy narrows gets only its tools (`enabledTools`). When Codex cannot
   * be asked, the run gets no override (no enabled tools either, for the same reason) and the stored
   * list decides the servers, whose prompt still names the allowed tools; the log says why.
   *
   * A server a Codex plugin brings takes no `mcp_servers.<name>` override (codexAccepts), so its plugin
   * is switched off instead (`disablePlugins`), with everything else the plugin brings. A plugin that
   * brings a server of this run stays on, and its other servers are switched off inside it
   * (`disablePluginServers`, codex 0.155.0 lists such a server as off and keeps the plugin). A plugin's
   * server cannot be narrowed to some tools. A server that stays on against all this keeps all of its
   * tools and the log names it: Codex refused its override or still lists it, no override can name
   * it, or a policy narrows a plugin's server. A config.toml server whose name is not a bare TOML key
   * stays on too; the page says so (cannotDisable), the log does not.
   *
   * With the built-in Context7 (`context7`), unless the agent's own context7 assignment is usable in
   * this run, the same fresh list says whether Codex has a context7 of the person's: one a run can use,
   * or one waiting for a sign-in it does not need (CODEX_OWN_CONTEXT7), is kept on and offered as
   * Context7; one it cannot (off, a flag it could not read) is left as it would be without Context7,
   * and the run gets none. Without one the run defines
   * Context7 for itself (a definition is no override of a table Codex has, so it is not part of the
   * check), with the key in its environment. A list that fails, or that could not be read in full,
   * gives no definition: it could miss the person's own context7, and a definition over it can break
   * Codex's config.
   */
  private async codexRun(projectId: string, agent: Agent, cwd: string, usable: AssignedServer[], context7: boolean): Promise<RunServers> {
    const fresh = await this.freshServers(cwd);
    if ('reason' in fresh) {
      if (this.cloudflareNames('codex').size) throw new DomainError('conflict', m.srv_mcp_cloudflare_isolation_failed());
      this.d.events.append({ projectId, type: 'mcp.overrides_skipped', payload: { agentId: agent.id, reason: fresh.reason }, actor: 'system' });
      return { servers: usable, nativeToolsUncertain: true };
    }
    const runnableNow = new Set(fresh.servers.filter((s) => RUNNABLE.has(s.status)).map((s) => s.name));
    const knownCloudflare = this.cloudflareNames('codex');
    for (const server of fresh.servers) if (isCloudflareServer(server)) knownCloudflare.add(server.name);
    const cloudflareEnabled = this.cloudflare(projectId).enabled;
    const servers = usable.filter((s) => runnableNow.has(s.name) && (cloudflareEnabled || !knownCloudflare.has(s.name)));
    const keep = new Set(servers.map((s) => s.name));
    // Not when the agent's own context7 assignment is usable now: that one is the run's.
    const theirs = fresh.servers.find((s) => s.name === CONTEXT7_NAME);
    const builtin = context7 && !keep.has(CONTEXT7_NAME) && (theirs ? CODEX_OWN_CONTEXT7.has(theirs.status) : fresh.complete);
    // The person's own context7, usable: it stays as Codex loads it, plugin and all. Not usable: as
    // without Context7, switched off like any server the agent was not given.
    if (builtin && theirs) keep.add(CONTEXT7_NAME);
    const defined = builtin && !theirs ? codexContext7(this.context7Key()) : {};
    if (builtin) servers.push(context7Server());
    const pluginsOf = codexPluginsByServer(this.d.home);
    const held = new Set([...keep].flatMap((name) => pluginsOf.get(name) ?? []));
    const overrides: CodexOverride[] = [];
    const viaPlugins = new Set<string>();
    // Plugin servers that no override can reach: they stay on.
    const unreachable = new Set<string>();
    for (const { name, status } of fresh.servers) {
      if (!CODEX_LOADS.has(status) || keep.has(name)) continue;
      const plugins = pluginsOf.get(name);
      if (!plugins) {
        // A name that is not a bare TOML key cannot be addressed, so it is named in no override.
        if (BARE_KEY.test(name)) overrides.push({ kind: 'off', name });
      } else if (plugins.every((id) => isCodexPluginKey(id) && (!held.has(id) || BARE_KEY.test(name)))) {
        viaPlugins.add(name);
        for (const id of plugins) {
          if (held.has(id)) overrides.push({ kind: 'pluginServer', plugin: id, name });
          else if (!overrides.some((o) => o.kind === 'plugin' && o.plugin === id)) overrides.push({ kind: 'plugin', plugin: id });
        }
      } else {
        unreachable.add(name);
      }
    }
    for (const s of servers) {
      if (!s.tools) continue;
      if (pluginsOf.has(s.name)) unreachable.add(s.name);
      else if (BARE_KEY.test(s.name)) overrides.push({ kind: 'tools', name: s.name, tools: s.tools });
    }

    const checked = await this.codexAccepts(cwd, overrides);
    const taken = (o: CodexOverride) => checked.accepted.includes(o);
    const refused = new Set(overrides.flatMap((o) => (o.kind === 'off' || o.kind === 'tools') && !taken(o) ? [o.name] : []));
    const listedOn = new Set(checked.listed.filter((s) => CODEX_LOADS.has(s.status)).map((s) => s.name));
    // A plugin's server is off when the check no longer lists it on and each of its plugins took the override meant for it.
    const pluginOff = (name: string, id: string) => overrides.some((o) => taken(o) && ((o.kind === 'plugin' && o.plugin === id) || (o.kind === 'pluginServer' && o.plugin === id && o.name === name)));
    const stillOn = (name: string) => listedOn.has(name) || !(pluginsOf.get(name) ?? []).every((id) => pluginOff(name, id));
    const dropped = fresh.servers.map((s) => s.name).filter((name) => refused.has(name) || unreachable.has(name) || (viaPlugins.has(name) && stillOn(name)));
    if (dropped.length) this.d.events.append({ projectId, type: 'mcp.overrides_dropped', payload: { agentId: agent.id, servers: dropped }, actor: 'system' });
    const nativeToolsUncertain = dropped.length > 0 || !fresh.complete || !checked.complete || fresh.servers.some(({ name, status }) => {
      if (!CODEX_LOADS.has(status) || keep.has(name)) return false;
      if (pluginsOf.has(name)) return stillOn(name);
      return listedOn.has(name) || !checked.accepted.some((override) => override.kind === 'off' && override.name === name);
    });
    if (nativeToolsUncertain && knownCloudflare.size) throw new DomainError('conflict', m.srv_mcp_cloudflare_isolation_failed());
    return { servers, run: { ...codexRunMcp(checked.accepted), ...defined }, ...(nativeToolsUncertain ? { nativeToolsUncertain: true } : {}) };
  }

  /**
   * The overrides Codex starts with, asked in the run's directory with the arguments the run gets
   * (codexMcpArgs), and what it lists with them. Codex refuses to start when a `mcp_servers.<name>`
   * override names a server no config file defines, which is how a plugin brings its servers (codex
   * 0.155.0, 2026-10-19: `Adobe` of adobe-for-creativity is left a table without a transport, "invalid
   * transport in `mcp_servers.Adobe`"). All overrides are tried at once; only when that fails, each on
   * its own, and those it takes once more together, as the run gets them. A listing that fails or
   * throws takes nothing, and a set that fails together leaves the run without overrides.
   */
  private async codexAccepts(cwd: string, overrides: CodexOverride[]): Promise<{ accepted: CodexOverride[]; listed: McpServerInfo[]; complete: boolean }> {
    const check = async (some: CodexOverride[]): Promise<{ listed: McpServerInfo[]; complete: boolean } | null> => {
      try {
        const listing = await (this.d.list ?? listMcp)(adapters.codex, cwd, { overrides: codexMcpArgs(codexRunMcp(some)) });
        return listing.error === undefined || listing.servers.length > 0 ? { listed: listing.servers, complete: listing.error === undefined } : null;
      } catch {
        return null;
      }
    };
    if (!overrides.length) return { accepted: [], listed: [], complete: true };
    const all = await check(overrides);
    if (all) return { accepted: overrides, ...all };
    const each = (await Promise.all(overrides.map(async (o) => ((await check([o])) ? [o] : [])))).flat();
    const together = each.length ? await check(each) : null;
    return together ? { accepted: each, ...together } : { accepted: [], listed: [], complete: false };
  }

  /**
   * The servers as their tool policies leave them: a server whose policy allows all tools (or that
   * has no policy) stays as it is, one that allows some gets them as its `tools` (for Antigravity
   * only those it is also granted), and one left with none is dropped, as if it were not assigned.
   * `policyProject` gives the project a server's policy belongs to (policyProjectId).
   */
  private narrowed(servers: AssignedServer[], provider: ProviderId, policyProject: (name: string) => string | null): AssignedServer[] {
    const policies = this.d.policies;
    if (!policies) return servers;
    return servers.flatMap((server) => {
      const allowed = policies.allowedTools(policies.get(provider, server.name, policyProject(server.name)));
      if (allowed === 'all') return [server];
      const granted = server.tools;
      const tools = granted ? allowed.filter((tool) => granted.includes(tool)) : allowed;
      return tools.length ? [{ ...server, tools }] : [];
    });
  }

  /** Absence of an audited tool listing is not permission to widen a native MCP allow rule. */
  private readOnlyServers(servers: AssignedServer[], provider: ProviderId, policyProject: (name: string) => string | null): AssignedServer[] {
    return servers.flatMap(server => {
      const listed = this.d.policies?.get(provider, server.name, policyProject(server.name))?.tools ?? [];
      const tools = listed.filter(tool => tool.readOnly === true && ANTIGRAVITY_TOOL_NAME.test(tool.name)
        && (!server.tools || server.tools.includes(tool.name))).map(tool => tool.name);
      return tools.length ? [{ ...server, tools }] : [];
    });
  }

  /**
   * Codex's servers as listed now. A listing that read some servers is used even when it also has an
   * error (`complete` false: a server can be missing from it); one that read none, or that threw,
   * gives the reason instead: the listing's own error text (listMcp has already cleaned it), or a fixed one.
   */
  private async freshServers(cwd: string): Promise<{ servers: McpServerInfo[]; complete: boolean } | { reason: string }> {
    try {
      const listing = await (this.d.list ?? listMcp)(adapters.codex, cwd);
      if (listing.error !== undefined && listing.servers.length === 0) return { reason: listing.error || NO_CODEX_LIST };
      return { servers: listing.servers, complete: listing.error === undefined };
    } catch {
      return { reason: NO_CODEX_LIST };
    }
  }

  private assignment(id: string): McpAssignment {
    const row = this.d.db.prepare('SELECT * FROM mcp_assignments WHERE id = ?').get(id) as AssignmentRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_mcp_assignment_not_found(), { assignmentId: id });
    return assignmentOf(row);
  }

  /** The ids and names only: the instruction is the person's text and stays out of events. */
  private eventPayload(a: McpAssignment): Record<string, string> {
    return { assignmentId: a.id, provider: a.provider, serverName: a.serverName, agentId: a.agentId };
  }

  /** Throws unless the server is in the project's last list of that CLI and a run of it can load the server. */
  assertAssignable(projectId: string, provider: ProviderId, serverName: string): void {
    const label = CLI_LABEL[provider];
    const stored = this.stored(projectId, provider);
    if (!stored) throw new DomainError('validation_error', m.srv_mcp_cli_not_listed({ cli: label }));
    const found = (JSON.parse(stored.servers) as McpRow[]).find((row) => row.name === serverName);
    if (!found) throw new DomainError('validation_error', m.srv_mcp_server_not_listed({ cli: label }));
    if (provider !== 'claude-code') return;
    // A run can only load a Claude server whose definition Orqestria can copy from the config files.
    if (found.kind !== 'own') throw new DomainError('validation_error', m.srv_mcp_connector_unavailable());
    if (!found.scope) throw new DomainError('validation_error', m.srv_mcp_server_not_defined());
  }

  /**
   * The servers that connect to `host`, from the last lists of every project and every CLI (nothing is listed now),
   * each with the project its tool policy belongs to (policyProjectId): the same shared server of several projects
   * once, a server local to a project under that project. Claude's connectors and plugin servers are not among them.
   */
  serversAtHost(host: string): Array<{ provider: ProviderId; name: string; policyProjectId: string | null }> {
    const wanted = host.toLowerCase();
    const found = new Map<string, { provider: ProviderId; name: string; policyProjectId: string | null }>();
    const rows = this.d.db.prepare('SELECT project_id, provider, servers FROM mcp_snapshots ORDER BY project_id, provider').all() as unknown as Array<{ project_id: string; provider: ProviderId; servers: string }>;
    for (const row of rows) {
      for (const server of JSON.parse(row.servers) as McpRow[]) {
        if (!isListed(server) || server.host?.toLowerCase() !== wanted) continue;
        const policyProject = policyProjectId(row.provider, server.scope ?? null, row.project_id);
        found.set(JSON.stringify([row.provider, server.name, policyProject]), { provider: row.provider, name: server.name, policyProjectId: policyProject });
      }
    }
    return [...found.values()];
  }

  /** The servers of the last list; null when the CLI was never listed for the project. */
  private storedServers(projectId: string, provider: ProviderId): McpRow[] | null {
    const row = this.stored(projectId, provider);
    return row ? JSON.parse(row.servers) as McpRow[] : null;
  }

  private stored(projectId: string, provider: ProviderId): SnapshotRow | undefined {
    return this.d.db.prepare('SELECT checked_at, servers, error FROM mcp_snapshots WHERE project_id = ? AND provider = ?').get(projectId, provider) as SnapshotRow | undefined;
  }

  /** The listed servers as rows: the known fields only, and where each one applies in this project. */
  private rows(provider: ProviderId, listed: McpServerInfo[], repoPath: string): McpRow[] {
    const scopes = provider === 'claude-code' ? claudeOwnServerScopes(this.d.home, repoPath) : {};
    const grants = provider === 'antigravity' ? antigravityGrants(this.d.home) : {};
    const pluginsOf = provider === 'codex' ? codexPluginsByServer(this.d.home) : new Map<string, string[]>();
    return listed.filter(isListed).map((info) => {
      const base: McpServerInfo = { name: info.name, kind: info.kind, transport: info.transport, host: info.host, status: info.status, ...(info.oauth ? { oauth: true as const } : {}) };
      if (provider === 'claude-code') {
        const found = info.kind === 'own' ? own(scopes, info.name) : undefined;
        if (!found) return { ...base, inProject: 'all' };
        return { ...base, scope: found.scope, inProject: found.offHere ? 'off' : found.scope === 'user' ? 'all' : 'this' };
      }
      const inProject = info.status === 'off' ? null : 'all';
      if (provider === 'antigravity') return { ...base, inProject, grant: own(grants, info.name) ?? null };
      const plugins = pluginsOf.get(info.name);
      return { ...base, inProject, ...(plugins ? { plugins } : {}), ...(codexCanSwitchOff(info.name, plugins) ? {} : { cannotDisable: true as const }) };
    });
  }
}
