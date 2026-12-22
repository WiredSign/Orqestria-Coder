/**
 * The Tools dialog of one MCP server in one project: which policy row is the server's, "Load tools",
 * and saving the policy (McpToolPolicies keeps the rows).
 *
 * The row: `policyProjectId`, with a Claude Code server's scope read from Claude's own config files
 * (a local-scope or `.mcp.json` server's policy belongs to the project; everything else is shared).
 *
 * Load tools reaches the server the way its CLI would, from the CLI's own definition, read fresh:
 *  - Claude Code: its config files (`claudeServerDefinitions`), stdio or http; an SSE server is not
 *    supported. A server that wants a sign-in (401/403) is listed through Claude Code itself, and
 *    is still `auth` when Claude Code cannot list it either. A `.mcp.json` server is someone's file
 *    in the repository: it is started only when the person approved it here and did not turn it off
 *    (`not_approved` otherwise, and nothing starts, not even Claude Code). An approval in the repo's
 *    `.claude/settings.local.json` counts only while git does not track that file, as in Claude Code.
 *  - Codex: `codex mcp get <server> --json`, run like the install commands (in the Orqestria data
 *    folder); the variables a server names (`env_vars`, `env_http_headers`, `bearer_token_env_var`)
 *    are read from this process. A server switched off in Codex is not started (`switched_off`).
 *  - Antigravity: `mcpServers[<server>]` of `~/.gemini/config/mcp_config.json`; one switched off
 *    there (`"disabled": true`, which `agy mcp disable` writes) is not started (`switched_off`).
 * A definition that cannot be read or has a shape this does not know is `not_supported`. The
 * definition holds the server's secrets: it lives in memory for the listing only, and none of it is
 * logged, stored, put into an event or returned. Only the tools' names, descriptions and read-only
 * flags are kept.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adapters, claudeOwnServerScopes, claudeServerDefinitions, MCP_SERVER_NAME, type ProviderId } from '@orqestria/providers';
import { git } from './git.ts';
import { runCli, type CliRunner } from './mcpInstall.ts';
import {
  listTools,
  listToolsViaClaudeInit,
  policyProjectId,
  type CliRunnerStream,
  type ListedTool,
  type McpToolPolicies,
  type ToolPolicy,
  type ToolPolicyView,
  type ToolSource,
  type PrepareStdio,
} from './mcpTools.ts';
import type { Project, ProjectRegistry } from './projects.ts';

/** Why a server's tools could not be listed; the UI words each. `switched_off`: the person switched it off in its CLI. */
export type LoadToolsError = 'timeout' | 'auth' | 'failed' | 'not_supported' | 'not_approved' | 'switched_off';

/** `codex mcp get` gets as long as an install command. */
const CODEX_GET_TIMEOUT_MS = 30_000;
/** Whether git tracks the local settings file. */
const GIT_TRACKED_TIMEOUT_MS = 10_000;
const LOCAL_SETTINGS = '.claude/settings.local.json';
/** The definition could not be read in time. */
const TIMED_OUT = Symbol('timed out'); // i18n-ignore: a marker, shown to nobody

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (record: Json, key: string): unknown => (Object.hasOwn(record, key) ? record[key] : undefined);

/** A list of strings; null when it is not one. Missing (undefined or null) is an empty list. */
function strings(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
}

/** An object of string values; null when it is not one. Missing (undefined or null) is an empty object. */
function stringMap(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  if (!isRecord(value) || !Object.values(value).every((item) => typeof item === 'string')) return null;
  return { ...(value as Record<string, string>) };
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

function stdio(command: unknown, args: unknown, env: unknown, cwd: string): ToolSource | null {
  const argv = strings(args);
  const variables = stringMap(env);
  return nonEmpty(command) && argv && variables ? { kind: 'stdio', command, args: argv, env: variables, cwd } : null;
}

function http(url: unknown, headers: unknown): ToolSource | null {
  const sent = stringMap(headers);
  return nonEmpty(url) && sent ? { kind: 'http', url, headers: sent } : null;
}

/** Claude Code: `{ type?: 'stdio', command, args?, env? }` or `{ type: 'http', url, headers? }`; SSE and anything else is null. */
function claudeSource(definition: Json, cwd: string): ToolSource | null {
  const type = own(definition, 'type');
  if (type === undefined || type === 'stdio') return stdio(own(definition, 'command'), own(definition, 'args'), own(definition, 'env'), cwd);
  if (type === 'http') return http(own(definition, 'url'), own(definition, 'headers'));
  return null;
}

/**
 * Codex (`codex mcp get --json`): a stdio transport gets its `env` plus the variables `env_vars`
 * names that this process has; a streamable_http one its `http_headers`, each `env_http_headers`
 * header whose variable is set, and `Authorization: Bearer` from `bearer_token_env_var` when it holds
 * a token. A server with `enabled: false` is null.
 */
function codexSource(definition: Json, cwd: string, env: NodeJS.ProcessEnv): ToolSource | null {
  // Switched off by the person: not started for a listing either.
  if (own(definition, 'enabled') === false) return null;
  const transport = own(definition, 'transport');
  if (!isRecord(transport)) return null;
  const type = own(transport, 'type');
  if (type === 'stdio') {
    const names = strings(own(transport, 'env_vars'));
    const variables = stringMap(own(transport, 'env'));
    if (!names || !variables) return null;
    for (const name of names) {
      const value = env[name];
      if (value !== undefined) variables[name] = value;
    }
    const dir = own(transport, 'cwd');
    return stdio(own(transport, 'command'), own(transport, 'args'), variables, nonEmpty(dir) ? dir : cwd);
  }
  if (type === 'streamable_http') {
    const headers = stringMap(own(transport, 'http_headers'));
    const fromEnv = stringMap(own(transport, 'env_http_headers'));
    if (!headers || !fromEnv) return null;
    for (const [header, name] of Object.entries(fromEnv)) {
      const value = env[name];
      if (value !== undefined) headers[header] = value;
    }
    const bearer = own(transport, 'bearer_token_env_var');
    const token = nonEmpty(bearer) ? env[bearer] : undefined;
    if (nonEmpty(token)) headers.Authorization = `Bearer ${token}`; // i18n-ignore: an HTTP header
    return http(own(transport, 'url'), headers);
  }
  return null;
}

/**
 * Antigravity: `{ command, args?, env? }`, or `{ serverUrl, headers? }` (also `url` or `httpUrl`);
 * agy 1.4.2 adds `disabled` to every entry. A server with `disabled: true` is null.
 */
function antigravitySource(definition: Json, cwd: string): ToolSource | null {
  // Switched off by the person: not started for a listing either.
  if (own(definition, 'disabled') === true) return null;
  if (own(definition, 'command') !== undefined) return stdio(own(definition, 'command'), own(definition, 'args'), own(definition, 'env'), cwd);
  const url = own(definition, 'serverUrl') ?? own(definition, 'url') ?? own(definition, 'httpUrl');
  return url === undefined ? null : http(url, own(definition, 'headers'));
}

/**
 * How to reach a server for a listing, from its CLI's own definition; null when the definition has a
 * shape this does not know (or an SSE transport). A stdio server starts in `cwd` unless its
 * definition names a folder; `env` is where Codex's named variables are read (this process by default).
 */
export function toolSourceOf(provider: ProviderId, definition: unknown, options: { cwd: string; env?: NodeJS.ProcessEnv }): ToolSource | null {
  if (!isRecord(definition)) return null;
  if (provider === 'claude-code') return claudeSource(definition, options.cwd);
  if (provider === 'codex') return codexSource(definition, options.cwd, options.env ?? process.env);
  return antigravitySource(definition, options.cwd);
}

/**
 * Whether git tracks (or has staged) the file in this folder's repository; true whenever git cannot
 * say, so an unknown file never counts as the person's. Asked through Orqestria's git (no hooks,
 * prompts or gpg), with no fsmonitor program for this call either: the repository's config is not
 * the person's.
 */
export async function gitTracks(repoPath: string, file: string, run: typeof git = git): Promise<boolean> {
  try {
    const ran = await run(repoPath, ['-c', 'core.fsmonitor=false', 'ls-files', '--error-unmatch', '--', file], { allowFailure: true, timeoutMs: GIT_TRACKED_TIMEOUT_MS });
    // 1: git knows no such file. 0: tracked. Anything else (no repository, too slow): unknown.
    return ran.exitCode !== 1;
  } catch {
    // git could not be run.
    return true;
  }
}

/** A definition the person switched off in its CLI: Codex's `enabled: false`, Antigravity's `disabled: true`. */
function switchedOff(provider: ProviderId, definition: unknown): boolean {
  if (!isRecord(definition)) return false;
  if (provider === 'codex') return own(definition, 'enabled') === false;
  return provider === 'antigravity' && own(definition, 'disabled') === true;
}

export interface McpToolLoaderDeps {
  projects: ProjectRegistry;
  policies: McpToolPolicies;
  /** The person's home, where the CLIs keep their config files. */
  home: string;
  /** The Orqestria data folder, where `codex mcp get` runs (as the install commands do). */
  dataDir: string;
  /** The private folder for the Claude Code config file of a sign-in listing (runMcpDir). */
  mcpDir: string;
  /** Runs `codex mcp get` (tests replace it, so no test starts Codex). */
  run?: CliRunner;
  /** Runs Claude Code for a sign-in listing (tests replace it). */
  stream?: CliRunnerStream;
  /** Runtime-owned OS boundary for an explicitly configured local MCP server. */
  prepareStdio?: PrepareStdio;
}

type Listing = { tools: ListedTool[] } | { error: LoadToolsError };

export class McpToolLoader {
  private readonly d: McpToolLoaderDeps;

  constructor(d: McpToolLoaderDeps) {
    this.d = d;
  }

  /** What the Tools dialog shows for the server in this project. */
  view(projectId: string, provider: ProviderId, server: string): ToolPolicyView {
    const project = this.d.projects.get(projectId);
    return this.d.policies.view(provider, server, this.policyProject(project, provider, server));
  }

  /**
   * Lists the server's tools and keeps the listing (saveListing, whose grant errors reach the caller).
   * Answers the view, or why the tools could not be listed (then nothing changes).
   */
  async load(projectId: string, provider: ProviderId, server: string): Promise<ToolPolicyView | { error: LoadToolsError }> {
    const project = this.d.projects.get(projectId);
    const key = this.policyProject(project, provider, server);
    const listed = await this.listing(project, provider, server);
    if ('error' in listed) return { error: listed.error };
    this.d.policies.saveListing(provider, server, key, listed.tools);
    return this.d.policies.view(provider, server, key);
  }

  /** Saves the server's policy in this project (McpToolPolicies.save) and answers the view. */
  save(projectId: string, provider: ProviderId, server: string, input: { mode: ToolPolicy['mode']; allowed?: string[] }, actor: string): ToolPolicyView {
    const project = this.d.projects.get(projectId);
    const key = this.policyProject(project, provider, server);
    this.d.policies.save(provider, server, key, input, actor);
    return this.d.policies.view(provider, server, key);
  }

  /** The project the server's policy row belongs to (policyProjectId), Claude's scope read from its config files now. */
  private policyProject(project: Project, provider: ProviderId, server: string): string | null {
    if (provider !== 'claude-code') return policyProjectId(provider, null, project.id);
    const scopes = claudeOwnServerScopes(this.d.home, project.repoPath);
    return policyProjectId(provider, Object.hasOwn(scopes, server) ? scopes[server]!.scope : null, project.id);
  }

  private async listing(project: Project, provider: ProviderId, server: string): Promise<Listing> {
    // A stdio server starts in the project folder, as in a run, unless its definition names one.
    const cwd = project.repoPath;
    if (provider === 'claude-code' && !(await this.claudeMayStart(project, server))) return { error: 'not_approved' };
    const definition = provider === 'claude-code' ? this.claudeDefinition(project, server)
      : provider === 'codex' ? await this.codexDefinition(server)
      : this.antigravityDefinition(server);
    if (definition === TIMED_OUT) return { error: 'timeout' };
    if (switchedOff(provider, definition)) return { error: 'switched_off' };
    const source = definition === null ? null : toolSourceOf(provider, definition, { cwd });
    if (!source) return { error: 'not_supported' };
    const listed = await listTools(source, undefined, { prepareStdio: this.d.prepareStdio });
    // A server that wants a sign-in Orqestria does not hold: Claude Code may have it, and says the tools when it starts.
    if ('error' in listed && listed.error === 'auth' && provider === 'claude-code') {
      const viaClaude = await listToolsViaClaudeInit({ mcpDir: this.d.mcpDir, ...(this.d.stream ? { run: this.d.stream } : {}) }, server, definition, cwd);
      // When Claude Code cannot reach it either, the sign-in is still what is missing.
      return 'error' in viaClaude && viaClaude.error === 'failed' ? { error: 'auth' } : viaClaude;
    }
    return listed;
  }

  /** False for a `.mcp.json` server the person has not approved for this repo, or turned off here: Claude Code would not start it. */
  private async claudeMayStart(project: Project, server: string): Promise<boolean> {
    const scopes = claudeOwnServerScopes(this.d.home, project.repoPath);
    const scope = Object.hasOwn(scopes, server) ? scopes[server]! : undefined;
    if (scope?.scope !== 'project') return true;
    if (scope.offHere) return false;
    if (scope.approvedHere === true) return true;
    // A settings.local.json that git tracks came with the repository: its approval is not the person's.
    return scope.approvedInLocalSettings === true && !(await gitTracks(project.repoPath, LOCAL_SETTINGS));
  }

  private claudeDefinition(project: Project, server: string): unknown {
    const definitions = claudeServerDefinitions(this.d.home, project.repoPath, [server]);
    return Object.hasOwn(definitions, server) ? definitions[server] : null;
  }

  /** Codex's definition of the server, from `codex mcp get --json` in the data folder; null when it cannot be had. */
  private async codexDefinition(server: string): Promise<unknown> {
    // The name goes into the argv: never one that could read as a flag.
    if (!MCP_SERVER_NAME.test(server)) return null;
    let ran: Awaited<ReturnType<CliRunner>>;
    try {
      ran = await (this.d.run ?? runCli)(adapters.codex.binary, ['mcp', 'get', server, '--json'], this.d.dataDir, CODEX_GET_TIMEOUT_MS);
    } catch {
      return null;
    }
    if (ran.timedOut) return TIMED_OUT;
    if (ran.exitCode !== 0) return null;
    try {
      return JSON.parse(ran.stdout) as unknown;
    } catch {
      return null;
    }
  }

  /** `mcpServers[<server>]` of Antigravity's `mcp_config.json`; null when the file or the entry is not there or not readable. */
  private antigravityDefinition(server: string): unknown {
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(join(this.d.home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    } catch {
      return null;
    }
    const servers = isRecord(config) ? own(config, 'mcpServers') : undefined;
    return isRecord(servers) ? (own(servers, server) ?? null) : null;
  }
}
