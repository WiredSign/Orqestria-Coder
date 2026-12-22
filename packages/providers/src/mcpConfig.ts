/**
 * The few fields of the CLIs' own config files that the Integrations page and the runs need:
 * which MCP servers Claude Code has of its own and in which scope, the model its settings name,
 * the MCP tools Antigravity has been granted, and which Codex plugin brings which MCP server. Read
 * only, from plain JSON (and the plugin tables of Codex's config.toml); a file that is missing or
 * broken reads as empty, and every entry of an unexpected shape is skipped.
 *
 * `claudeServerDefinitions` returns raw server definitions, environment variables included, so
 * they can be written to a private file for one run. Never log or show them.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export interface ClaudeOwnScope {
  scope: 'user' | 'local' | 'project';
  /** A `.mcp.json` server that the person turned off for this repo. */
  offHere: boolean;
  /**
   * `.mcp.json` servers only: the person approved it for this repo (named in `enabledMcpjsonServers`,
   * or `enableAllProjectMcpServers` is true) in a file of their own: `~/.claude/settings.json`, or
   * the repo's entry in `~/.claude.json`, where older versions kept it. Claude Code starts one only
   * when it is approved and not off here; until then it is a file in the repository that nobody agreed to run.
   */
  approvedHere?: boolean;
  /**
   * `.mcp.json` servers only, set only when true: approved in the repo's `.claude/settings.local.json`,
   * where Claude Code writes the person's answer. Claude Code 2.1.289 counts that file only while git
   * does not track it (a repository cannot approve its own servers), which the caller has to check.
   */
  approvedInLocalSettings?: true;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The file's JSON object, or an empty one when it is missing, broken or not an object. */
function readJsonObject(path: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** A key of the object itself, never one inherited from `Object.prototype`. */
function ownValue(object: JsonObject, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** The `mcpServers` of a config object, keeping the entries whose definition is an object. */
function serverDefinitions(config: unknown): JsonObject {
  const servers = isObject(config) ? ownValue(config, 'mcpServers') : undefined;
  if (!isObject(servers)) return {};
  return Object.fromEntries(Object.entries(servers).filter(([, definition]) => isObject(definition)));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

interface ClaudeScopes {
  /** `projects[<repoPath>]` of `~/.claude.json`, looked up exactly as passed. */
  local: JsonObject;
  user: JsonObject;
  project: JsonObject;
  /** `disabledMcpjsonServers` of this repo, from any of the files below. */
  offHere: Set<string>;
  /** `enabledMcpjsonServers` of the person's own files, or every server when one has `enableAllProjectMcpServers: true`. */
  approvedHere: Set<string> | 'all';
  /** The same, from the repo's `.claude/settings.local.json`. */
  approvedLocally: Set<string> | 'all';
}

/** The `.mcp.json` servers these settings approve: every one when one of them says `enableAllProjectMcpServers: true`. */
function approvals(sources: JsonObject[]): Set<string> | 'all' {
  if (sources.some((source) => ownValue(source, 'enableAllProjectMcpServers') === true)) return 'all';
  return new Set(sources.flatMap((source) => stringList(ownValue(source, 'enabledMcpjsonServers'))));
}

/**
 * The servers of every scope, and what the person answered for this repo's `.mcp.json` servers.
 * Claude Code 2.1.289 reads those answers from its settings files (and moves the ones older
 * versions kept in `~/.claude.json` there): a server is off when any of them turns it off, the
 * repository's shared `.claude/settings.json` included; it is approved only by the person's own
 * `~/.claude/settings.json` or `.claude/settings.local.json`, never by the shared file.
 */
function readClaudeScopes(home: string, repoPath: string): ClaudeScopes {
  const claudeJson = readJsonObject(join(home, '.claude.json'));
  const projects = ownValue(claudeJson, 'projects');
  const thisRepo = isObject(projects) ? ownValue(projects, repoPath) : undefined;
  const legacy = isObject(thisRepo) ? thisRepo : {};
  const userSettings = readJsonObject(join(home, '.claude', 'settings.json'));
  const sharedSettings = readJsonObject(join(repoPath, '.claude', 'settings.json'));
  const localSettings = readJsonObject(join(repoPath, '.claude', 'settings.local.json'));
  return {
    local: serverDefinitions(thisRepo),
    user: serverDefinitions(claudeJson),
    project: serverDefinitions(readJsonObject(join(repoPath, '.mcp.json'))),
    offHere: new Set([legacy, userSettings, sharedSettings, localSettings].flatMap((source) => stringList(ownValue(source, 'disabledMcpjsonServers')))),
    approvedHere: approvals([legacy, userSettings]),
    approvedLocally: approvals([localSettings]),
  };
}

/** Scope of each of the person's own Claude servers for this repo, and for a `.mcp.json` server whether it is off or approved here. Local wins over project, project over user. */
export function claudeOwnServerScopes(home: string, repoPath: string): Record<string, ClaudeOwnScope> {
  const { local, user, project, offHere, approvedHere, approvedLocally } = readClaudeScopes(home, repoPath);
  const scopes = new Map<string, ClaudeOwnScope>();
  for (const name of Object.keys(user)) scopes.set(name, { scope: 'user', offHere: false });
  for (const name of Object.keys(project)) {
    const inLocalSettings = approvedLocally === 'all' || approvedLocally.has(name);
    scopes.set(name, {
      scope: 'project',
      offHere: offHere.has(name),
      approvedHere: approvedHere === 'all' || approvedHere.has(name),
      ...(inLocalSettings ? { approvedInLocalSettings: true as const } : {}),
    });
  }
  for (const name of Object.keys(local)) scopes.set(name, { scope: 'local', offHere: false });
  return Object.fromEntries(scopes);
}

/** The raw definitions of these servers, from the same files and precedence. Contains secrets: only for the run config file. */
export function claudeServerDefinitions(home: string, repoPath: string, names: string[]): Record<string, unknown> {
  const { local, user, project } = readClaudeScopes(home, repoPath);
  const found: Array<[string, unknown]> = [];
  for (const name of names) {
    const definition = ownValue(local, name) ?? ownValue(project, name) ?? ownValue(user, name);
    if (definition !== undefined) found.push([name, definition]);
  }
  return Object.fromEntries(found);
}

/** `model` from ~/.claude/settings.json, the model a --safe-mode run would use; null when unset. */
export function claudeSettingsModel(home: string): string | null {
  const model = ownValue(readJsonObject(join(home, '.claude', 'settings.json')), 'model');
  return typeof model === 'string' && model !== '' ? model : null;
}

/**
 * `mcp(<server>/<tool>)`; `<tool>` may be `*`. The server is everything before the first `/`.
 * agy 1.4.2 matches a rule against `<server>/<tool>` with a glob and documents no other shape: a bare
 * `mcp(<server>)` or `mcp(*)` is not known to grant anything, so it is not read as a grant.
 */
const MCP_GRANT = /^mcp\(([^/)][^/]*)\/(.+)\)$/;

/**
 * The allow rules agy 1.4.2 loads, from both files that hold them: `userSettings.globalPermissionGrants.allow`
 * of `~/.gemini/config/config.json`, and `permissions.allow` of `~/.gemini/antigravity-cli/settings.json`,
 * the file its headless denial points to. A file that is missing or misshapen adds nothing.
 */
function antigravityAllowRules(home: string): string[] {
  const settings = ownValue(readJsonObject(join(home, '.gemini', 'config', 'config.json')), 'userSettings');
  const shared = isObject(settings) ? ownValue(settings, 'globalPermissionGrants') : undefined;
  const permissions = ownValue(readJsonObject(join(home, '.gemini', 'antigravity-cli', 'settings.json')), 'permissions');
  return [
    ...(isObject(shared) ? stringList(ownValue(shared, 'allow')) : []),
    ...(isObject(permissions) ? stringList(ownValue(permissions, 'allow')) : []),
  ];
}

/**
 * Antigravity grants per server, only the `mcp(<server>/<tool>)` allow rules; every other rule is ignored.
 * `except`: rules to leave out, one occurrence each (the ones Orqestria wrote), so the rest are the person's own.
 */
export function antigravityGrants(home: string, except: readonly string[] = []): Record<string, 'all' | string[]> {
  const result = new Map<string, 'all' | string[]>();
  const skip = [...except];
  for (const entry of antigravityAllowRules(home)) {
    const skipped = skip.indexOf(entry);
    if (skipped !== -1) {
      skip.splice(skipped, 1);
      continue;
    }
    const match = MCP_GRANT.exec(entry);
    if (!match) continue;
    const [, server, tool] = match;
    if (!server || !tool) continue;
    const granted = result.get(server);
    if (tool === '*') result.set(server, 'all');
    else if (granted === undefined) result.set(server, [tool]);
    else if (granted !== 'all' && !granted.includes(tool)) granted.push(tool);
  }
  return Object.fromEntries(result);
}

/** `[plugins."<id>"]` or `[plugins.'<id>']`, the way Codex writes an installed plugin to config.toml. */
const CODEX_PLUGIN_TABLE = /^\[\s*plugins\s*\.\s*(?:"([^"\\]+)"|'([^']+)')\s*\](?:\s*#.*)?$/;
const CODEX_PLUGIN_OFF = /^enabled\s*=\s*false\s*(?:#.*)?$/;

/**
 * The plugins of Codex's config.toml, read line by line, minus those whose table says
 * `enabled = false`. A plugin written any other way (an inline table, a dotted key under `[plugins]`)
 * is not seen, so its servers count as config.toml's own.
 */
function codexConfiguredPlugins(codexHome: string): string[] {
  let text: string;
  try {
    text = readFileSync(join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  const plugins = new Map<string, boolean>();
  let table: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      const match = CODEX_PLUGIN_TABLE.exec(line);
      table = match ? (match[1] ?? match[2] ?? null) : null;
      if (table !== null && !plugins.has(table)) plugins.set(table, true);
    } else if (table !== null && CODEX_PLUGIN_OFF.test(line)) {
      plugins.set(table, false);
    }
  }
  return [...plugins].filter(([, enabled]) => enabled).map(([id]) => id);
}

/** One directory name: no separator, and not `.` or `..`, so a plugin id never leads out of the cache. */
const isDirName = (part: string): boolean => part !== '' && part !== '.' && part !== '..' && !/[/\\]/.test(part);

/** The directories in `dir` (a link to one counts), none when it cannot be read. */
function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.')).map((name) => join(dir, name)).filter((path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/** The manifests codex 0.155.0 looks for in a plugin, in its order. */
const CODEX_PLUGIN_MANIFESTS = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];

/**
 * The names of the MCP servers one installed copy of a plugin brings: those of the `mcpServers` of its
 * manifest, which is a file inside the plugin (a path, or a list of them), or the servers themselves
 * (`{ name: definition }`, or wrapped in `mcpServers`); `.mcp.json` when the manifest names none.
 * A file outside the plugin's folder is not read, as Codex does not read it.
 */
function codexPluginServerNames(root: string): string[] {
  const manifestDir = CODEX_PLUGIN_MANIFESTS.find((dir) => {
    try {
      return statSync(join(root, dir, 'plugin.json')).isFile();
    } catch {
      return false;
    }
  });
  const declared = manifestDir ? ownValue(readJsonObject(join(root, manifestDir, 'plugin.json')), 'mcpServers') : undefined;
  if (isObject(declared)) {
    const servers = isObject(ownValue(declared, 'mcpServers')) ? serverDefinitions(declared) : Object.fromEntries(Object.entries(declared).filter(([, definition]) => isObject(definition)));
    return Object.keys(servers);
  }
  const files = declared === undefined ? ['.mcp.json'] : typeof declared === 'string' ? [declared] : stringList(declared);
  return files.flatMap((file) => {
    const path = resolve(root, file);
    const inside = relative(root, path);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return [];
    return Object.keys(serverDefinitions(readJsonObject(path)));
  });
}

/**
 * The MCP server names each Codex plugin brings, by plugin id (`<plugin>@<marketplace>`): the
 * plugins config.toml lists and does not switch off, read from their copies in Codex's plugin cache
 * (`.codex/plugins/cache/<marketplace>/<plugin>/<version>/`), every version together. Plugins that
 * bring no server are left out. Names only: the definitions (they can hold secrets) are not returned.
 */
export function codexPluginServers(home: string): Record<string, string[]> {
  const codexHome = join(home, '.codex');
  const found: Array<[string, string[]]> = [];
  for (const id of codexConfiguredPlugins(codexHome)) {
    const at = id.lastIndexOf('@');
    const plugin = id.slice(0, at);
    const marketplace = id.slice(at + 1);
    if (at <= 0 || !isDirName(plugin) || !isDirName(marketplace)) continue;
    const names = new Set(subdirectories(join(codexHome, 'plugins', 'cache', marketplace, plugin)).flatMap(codexPluginServerNames));
    if (names.size) found.push([id, [...names].sort()]);
  }
  return Object.fromEntries(found);
}


/** Native MCP deny/ask rules survive strict run configs. Malformed settings fail closed. */
export function claudeMcpAllowedTools(home: string, repoPath: string, name: string, tools: readonly string[]): string[] {
  const files = [join(home, '.claude', 'settings.json'), join(repoPath, '.claude', 'settings.json'), join(repoPath, '.claude', 'settings.local.json')];
  const rules: string[] = [];
  for (const file of files) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isObject(parsed)) return [];
      if (stringList(ownValue(parsed, 'disabledMcpjsonServers')).includes(name)) return [];
      const permissions = ownValue(parsed, 'permissions');
      if (permissions === undefined) continue;
      if (!isObject(permissions)) return [];
      for (const kind of ['deny', 'ask']) {
        const value = ownValue(permissions, kind);
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.some(rule => typeof rule !== 'string')) return [];
        rules.push(...value as string[]);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return []; }
  }
  return tools.filter(tool => !rules.some(rule => {
    if (rule === '*') return true;
    if (!rule.startsWith('mcp')) return false;
    const identity = `mcp__${name}__${tool}`;
    // keyword-ok: native CLI permission glob, never user/model prose.
    const pattern = rule.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return rule === `mcp__${name}` || new RegExp(`^${pattern}$`).test(identity);
  }));
}

/** Read the native server tool restrictions without replacing the person's Codex definition. */
export function codexMcpAllowedTools(home: string, repoPath: string, name: string, tools: readonly string[]): string[] {
  let allowed = [...tools];
  for (const file of [join(home, '.codex', 'config.toml'), join(repoPath, '.codex', 'config.toml')]) {
    let text: string;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; return []; }
    let section = '';
    // keyword-ok: parse native TOML table/array syntax only; unknown restrictions deny access.
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      // A TOML comment (`#` outside a string) restricts nothing: an example setting a person left commented out stays off.
      const line = withoutTomlComment(lines[i]!).trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        section = line.replace(/["']/g, '').replace(/\s*#.*$/, '').replace(/\s/g, '');
        if (section.includes('mcp_servers') && section.includes(name) && section !== `[mcp_servers.${name}]` && !section.startsWith(`[mcp_servers.${name}.tools.`)) return [];
        continue;
      }
      const normalized = line.replace(/["']/g, '').replace(/\s/g, '');
      if ((normalized.includes('mcp_servers') && normalized.includes(name)) || (section === '[mcp_servers]' && normalized.startsWith(`${name}=`))) return [];
      if (section !== `[mcp_servers.${name}]` && !section.startsWith(`[mcp_servers.${name}.tools.`)) continue;
      const key = line.split('=')[0]?.trim().replace(/["']/g, '');
      if (!['enabled', 'enabled_tools', 'disabled_tools'].includes(key ?? '')) continue;
      let value = line.slice(line.indexOf('=') + 1).trim();
      if (key === 'enabled') {
        if (value === 'true') continue;
        if (section === `[mcp_servers.${name}]`) return [];
        const tool = section.slice(`[mcp_servers.${name}.tools.`.length, -1);
        allowed = allowed.filter(entry => entry !== tool); continue;
      }
      while (value.startsWith('[') && !value.includes(']') && i + 1 < lines.length) value += withoutTomlComment(lines[++i]!).trim();
      try {
        const list: unknown = JSON.parse(value.replace(/'([^']*)'/g, '"$1"'));
        if (!Array.isArray(list) || list.some(entry => typeof entry !== 'string')) return [];
        allowed = allowed.filter(tool => key === 'enabled_tools' ? list.includes(tool) : !list.includes(tool));
      } catch { return []; }
    }
  }
  return allowed;
}

/** A TOML line without its comment: the text before a `#` that stands outside a quoted string. */
function withoutTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = null; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}
