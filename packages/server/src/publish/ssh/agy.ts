/** Selected MCP configuration inside the disposable provider home; no global profile reads or writes. */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { MCP_SERVER_NAME, type TaskMode } from '@orqestria/providers';
import { CONTEXT7_NAME, CONTEXT7_TOOLS, CONTEXT7_URL } from '../../context7.ts';
import { DomainError } from '../../errors.ts';
import { IMAGES_NAME, imageToolNames } from '../../images/tools.ts';
import { layout } from '../../layout.ts';
import { SSH_NAME, sshAgentTools } from './tools.ts';
import type { AntigravityRunServer } from './agyDefinitions.ts';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const unavailable = () => new DomainError('conflict', m.srv_ssh_agent_bridge_setup());

export interface AntigravityRunSelection {
  images?: boolean;
  context7?: boolean;
  servers?: Record<string, AntigravityRunServer>;
}

/**
 * The shell commands a read-only Antigravity run may run without asking. A headless `agy` run
 * auto-denies every `run_command` that has no `command(<prefix>)` rule, and a reviewer, a planner or
 * a teammate answering a question reads the repository with these. Each rule is a command-line
 * prefix; none of these programs writes by itself, and the run's isolation keeps its working
 * directory read-only whatever a shell line adds (execution/backend.ts).
 */
export const READ_ONLY_COMMAND_RULES: readonly string[] = [
  'command(git log)', 'command(git diff)', 'command(git status)', 'command(git show)', 'command(git ls-files)', 'command(git branch)',
  'command(git blame)', 'command(git rev-parse)', 'command(git grep)',
  'command(ls)', 'command(cat)', 'command(head)', 'command(tail)', 'command(wc)', 'command(grep)', 'command(rg)', 'command(find)',
  'command(tree)', 'command(pwd)', 'command(file)', 'command(stat)', 'command(sed -n)', 'command(diff)',
  // agy checks each part of a chain (git log && echo --- && git diff): the parts that only print stay allowed too.
  // A read-only run cannot write with them either: its OS sandbox is read-only (providers/isolation.ts).
  'command(echo)', 'command(printf)', 'command(sort)', 'command(uniq)', 'command(cut)', 'command(nl)',
  'command(basename)', 'command(dirname)', 'command(realpath)', 'command(cd)', 'command(test)', 'command(which)',
  'command(git rev-list)', 'command(git merge-base)',
];

/** Only the runtime's explicitly selected native definitions enter this private, per-run file. */
export async function prepareAntigravityRunConfig(authHome: string, selection?: AntigravityRunSelection, mode: TaskMode = 'read_only', native: { webSearch?: boolean } = {}): Promise<void> {
  try {
    if (mode !== 'read_only' && mode !== 'workspace_write') throw unavailable();
    const servers = selectedServers(selection, mode);
    const definitions: Record<string, unknown> = Object.create(null); const allow: string[] = [];
    for (const [name, server] of servers) {
      definitions[name] = server.definition;
      allow.push(...(server.tools === 'all' ? [`mcp(${name}/*)`] : server.tools.map((tool) => `mcp(${name}/${tool})`)));
    }
    if (selection?.images) {
      definitions[IMAGES_NAME] = { command: process.execPath, args: [layout.agyBridge] };
      allow.push(...imageToolNames(mode).map((tool) => `mcp(${IMAGES_NAME}/${tool})`));
    }
    // A selected owner's Context7 keeps its credentials and exact tool policy. Never replace it
    // with the built-in endpoint or add grants beyond the selected definition's permissions.
    if (selection?.context7 && !Object.hasOwn(definitions, CONTEXT7_NAME)) {
      definitions[CONTEXT7_NAME] = { serverUrl: CONTEXT7_URL };
      allow.push(...CONTEXT7_TOOLS.map((tool) => `mcp(${CONTEXT7_NAME}/${tool})`));
    }
    // A read-only run reads the repository through the shell; without these it stops at its first command.
    if (mode === 'read_only') {
      // agy gates native reads separately from shell commands, even in plan mode.
      // The execution sandbox still denies protected files; plan mode receives no write grants.
      allow.push(...READ_ONLY_COMMAND_RULES, 'read_file(*)');
    }
    if (native.webSearch === true) allow.push('read_url(*)');
    // A run that writes builds, installs and tests with the shell, as a writing run on Claude or Codex does: headless
    // agy auto-denies every command without a rule (coffee run 17: a lead on Gemini installed nothing, ran no test and
    // imitated Laravel). The run's isolation keeps the shell to its working directory and off Orqestria's files.
    if (mode === 'workspace_write') allow.push('command(*)');
    const config = { mcpServers: definitions };
    if (Buffer.byteLength(JSON.stringify(config)) > 2 * 1024 * 1024) throw unavailable();
    const home = await privateHome(authHome);
    const settingsPath = join(home, '.gemini/antigravity-cli/settings.json');
    const settings = await objectFile(settingsPath);
    // Preserve only the auth helper's native billing selector; no global grants or hooks.
    const nextSettings = { ...(typeof settings.modelProvider === 'string' ? { modelProvider: settings.modelProvider } : {}), permissions: { allow } };
    if (Buffer.byteLength(JSON.stringify(nextSettings)) > 2 * 1024 * 1024) throw unavailable();
    await save(join(home, '.gemini/config/mcp_config.json'), config);
    await save(settingsPath, nextSettings);
  } catch { throw unavailable(); }
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CONTROL_ENV = /^(?:ORQESTRIA_|XDG_|SSH_)/i;
const CONTROL_ENV_NAMES = new Set(['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID']);
const plainRecord = (value: unknown): value is Record<string, unknown> => record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const textValue = (value: unknown): value is string => typeof value === 'string' && value.length <= 65_536 && !value.includes('\0');

function selectedServers(selection: AntigravityRunSelection | undefined, mode: TaskMode): Array<[string, AntigravityRunServer]> {
  if (selection === undefined) return [];
  if (!plainRecord(selection) || Object.keys(selection).some((key) => !['images', 'context7', 'servers'].includes(key))
    || ['images', 'context7'].some((key) => Object.hasOwn(selection, key) && typeof selection[key] !== 'boolean')) throw unavailable();
  if (!Object.hasOwn(selection, 'servers')) return [];
  if (!plainRecord(selection.servers) || Object.keys(selection.servers).length > 64) throw unavailable();
  return Object.entries(selection.servers).map(([name, raw]) => {
    if (!MCP_SERVER_NAME.test(name) || [SSH_NAME, IMAGES_NAME].includes(name) || !plainRecord(raw) || !exactKeys(raw, ['definition', 'tools'])) throw unavailable();
    const tools = raw.tools;
    if (tools !== 'all' && (!Array.isArray(tools) || tools.length === 0 || tools.length > 1024 || !tools.every((tool) => typeof tool === 'string' && TOOL_NAME.test(tool)))) throw unavailable();
    if (tools === 'all' && mode !== 'workspace_write') throw unavailable();
    const definition = raw.definition;
    if (!plainRecord(definition)) throw unavailable();
    let normalized: AntigravityRunServer['definition'];
    if (Object.hasOwn(definition, 'command')) {
      if (!exactKeys(definition, ['command', 'args', 'env']) || !textValue(definition.command) || !definition.command.trim() || /[\r\n]/.test(definition.command)
        || !Array.isArray(definition.args) || definition.args.length > 256 || !definition.args.every(textValue)) throw unavailable();
      normalized = { command: definition.command, args: [...definition.args], env: stringMap(definition.env, 'env') };
    } else {
      if (!exactKeys(definition, ['serverUrl', 'headers']) || !textValue(definition.serverUrl) || /[\x00-\x20\x7f]/.test(definition.serverUrl)) throw unavailable();
      const url = new URL(definition.serverUrl);
      if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw unavailable();
      normalized = { serverUrl: definition.serverUrl, headers: stringMap(definition.headers, 'headers') };
    }
    return [name, { definition: normalized, tools: tools === 'all' ? tools : [...new Set(tools)] }];
  });
}

function stringMap(value: unknown, kind: 'env' | 'headers'): Record<string, string> {
  if (!plainRecord(value) || Object.keys(value).length > 256) throw unavailable();
  const out: Record<string, string> = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    if (!textValue(item) || (kind === 'env'
      ? !ENV_NAME.test(key) || CONTROL_ENV.test(key) || CONTROL_ENV_NAMES.has(key.toUpperCase())
      : !HEADER_NAME.test(key) || /[\r\n]/.test(item))) throw unavailable();
    out[key] = item;
  }
  return out;
}

async function privateHome(authHome: string): Promise<string> {
  const home = resolve(authHome);
  if (home === resolve(homedir()) || home === '/' || home === resolve(process.env.HOME ?? homedir())) throw unavailable();
  const root = await lstat(home);
  if (!root.isDirectory() || root.isSymbolicLink()) throw unavailable();
  for (const part of ['.gemini', '.gemini/config', '.gemini/antigravity-cli']) {
    const path = join(home, part); await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw unavailable();
  }
  return home;
}

/** Call only for a run that has its own SSH capability. No token or original profile enters this helper. */
export async function prepareSshAntigravityRunHome(authHome: string): Promise<void> {
  try {
    const home = await privateHome(authHome);
    const configPath = join(home, '.gemini/config/mcp_config.json');
    const settingsPath = join(home, '.gemini/antigravity-cli/settings.json');
    const config = await objectFile(configPath); const settings = await objectFile(settingsPath);
    if (config.mcpServers !== undefined && !record(config.mcpServers)) throw unavailable();
    if (settings.permissions !== undefined && !record(settings.permissions)) throw unavailable();
    const permissions = record(settings.permissions) ? settings.permissions : {};
    if (permissions.allow !== undefined && (!Array.isArray(permissions.allow) || !permissions.allow.every((rule) => typeof rule === 'string'))) throw unavailable();
    const rules = sshAgentTools('workspace_write').map((tool) => `mcp(${SSH_NAME}/${tool.name})`);
    // No env field or URL: the child inherits only this run's scoped destination and bearer.
    config.mcpServers = { ...(config.mcpServers as Record<string, unknown> | undefined), [SSH_NAME]: { command: process.execPath, args: [layout.sshAgyBridge], disabled: false } };
    settings.permissions = { ...permissions, allow: [...new Set([...(permissions.allow as string[] | undefined ?? []), ...rules])] };
    await save(configPath, config); await save(settingsPath, settings);
  } catch { throw unavailable(); }
}

async function objectFile(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 2 * 1024 * 1024) throw unavailable();
    text = await readFile(path, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  const value: unknown = JSON.parse(text); if (!record(value)) throw unavailable(); return value;
}
async function save(path: string, value: Record<string, unknown>): Promise<void> {
  const temporary = join(dirname(path), `.ssh-mcp-${randomUUID()}`);
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
}
