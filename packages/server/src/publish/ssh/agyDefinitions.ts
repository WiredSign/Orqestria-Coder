/** Selected Antigravity connections only. No profile settings or ambient credentials are copied. */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_SERVER_NAME } from '@orqestria/providers';

export type AntigravityNativeDefinition =
  | { command: string; args: string[]; env: Record<string, string> }
  | { serverUrl: string; headers: Record<string, string> };
export interface AntigravityRunServer { definition: AntigravityNativeDefinition; tools: 'all' | string[] }
type Json = Record<string, unknown>;
const record = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: Json, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const textValue = (value: unknown): value is string => typeof value === 'string' && value.length <= 65_536 && !value.includes('\0');
const text = (value: unknown): value is string => textValue(value) && value.trim() !== '' && !/[\r\n]/.test(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 256 && value.every(textValue);
const stringMap = (value: unknown, kind: 'env' | 'headers'): value is Record<string, string> => record(value) && Object.keys(value).length <= 256 && Object.entries(value).every(([key, item]) => textValue(item) && (kind === 'env' ? /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !protectedEnv.test(key) : /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) && !/[\r\n]/.test(item)));
const reserved = new Set(['orqestria_ssh', 'orqestria_images']);
const protectedEnv = /^(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_.*|CODEX_HOME|CLAUDE_CONFIG_DIR|SSH_.*|ORQESTRIA_.*)$/i;
export const ANTIGRAVITY_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

function objectFile(home: string, parts: string[]): Json | null {
  try {
    let path = home;
    for (const part of parts) {
      path = join(path, part);
      const info = lstatSync(path);
      if (info.isSymbolicLink() || (info.isFile() && (info.nlink !== 1 || info.size > 2 * 1024 * 1024))) return null;
    }
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return record(value) ? value : null;
  } catch { return null; }
}

function normalized(value: unknown): AntigravityNativeDefinition | null {
  if (!record(value) || own(value, 'disabled') === true || (own(value, 'disabled') !== undefined && typeof value.disabled !== 'boolean')) return null;
  if (Object.hasOwn(value, 'command')) {
    if (Object.keys(value).some(key => !['command', 'args', 'env', 'disabled'].includes(key))) return null;
    const args = own(value, 'args') ?? []; const env = own(value, 'env') ?? {};
    if (!text(value.command) || !strings(args) || !stringMap(env, 'env')) return null;
    return { command: value.command, args: [...args], env: { ...env } };
  }
  if (Object.keys(value).some(key => !['serverUrl', 'url', 'httpUrl', 'headers', 'disabled'].includes(key))) return null;
  const urls = ['serverUrl', 'url', 'httpUrl'].filter(key => Object.hasOwn(value, key));
  const url = urls.length === 1 ? own(value, urls[0]!) : undefined; const headers = own(value, 'headers') ?? {};
  if (!text(url) || /\s/.test(url) || !stringMap(headers, 'headers')) return null;
  try { const parsed = new URL(url); if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null; } catch { return null; }
  return { serverUrl: url, headers: { ...headers } };
}

/** Fresh definitions for requested, nonreserved names; missing, disabled or unsafe entries are absent. */
export function antigravityServerDefinitions(home: string, names: readonly string[]): Record<string, AntigravityNativeDefinition> {
  const selected = [...new Set(names)].filter(name => MCP_SERVER_NAME.test(name) && !reserved.has(name)).slice(0, 64);
  if (!selected.length) return {};
  const config = objectFile(home, ['.gemini', 'config', 'mcp_config.json']);
  const definitions = config && own(config, 'mcpServers');
  if (!record(definitions)) return {};
  return Object.fromEntries(selected.flatMap(name => { const value = normalized(own(definitions, name)); return value ? [[name, value]] : []; }));
}

function permissionRules(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!record(value)) return [null];
  return ['deny', 'ask'].flatMap(key => {
    const rules = own(value, key);
    return rules === undefined ? [] : Array.isArray(rules) ? rules : [null];
  });
}
const glob = (pattern: string, value: string) => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value);

/** Only MCP deny/ask rules are considered; ambiguous MCP patterns conservatively block the server. */
export function antigravityRestrictedTools(home: string, names: readonly string[]): Record<string, 'all' | string[]> {
  if (!names.length) return {};
  const paths = [['.gemini', 'config', 'config.json'], ['.gemini', 'antigravity-cli', 'settings.json'], ['.gemini', 'settings.json']];
  const files = paths.map(parts => objectFile(home, parts));
  // A present permission file that cannot be safely interpreted must not lose a deny rule.
  const invalid = paths.some((parts, index) => {
    if (files[index]) return false;
    try { lstatSync(join(home, ...parts)); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  });
  if (invalid) return Object.fromEntries(names.map(name => [name, 'all']));
  const [shared, cli, extra] = files;
  const user = shared && own(shared, 'userSettings');
  if (user !== undefined && user !== null && !record(user)) return Object.fromEntries(names.map(name => [name, 'all']));
  const rules = [
    ...permissionRules(record(user) ? own(user, 'globalPermissionGrants') : undefined),
    ...permissionRules(cli ? own(cli, 'permissions') : undefined),
    ...permissionRules(extra ? own(extra, 'permissions') : undefined),
  ];
  const found: Array<[string, 'all' | string[]]> = [];
  for (const name of names) {
    const denied = new Set<string>(); let all = false;
    for (const rule of rules) {
      if (typeof rule !== 'string') { all = true; break; }
      if (!rule.startsWith('mcp(')) continue;
      const match = /^mcp\(([A-Za-z0-9_*-]+)\/([A-Za-z0-9_.*-]+)\)$/.exec(rule);
      if (!match) { all = true; break; }
      if (!glob(match[1]!, name)) continue;
      if (match[2]!.includes('*')) { all = true; break; }
      denied.add(match[2]!);
    }
    if (all || denied.size) found.push([name, all ? 'all' : [...denied]]);
  }
  return Object.fromEntries(found);
}
