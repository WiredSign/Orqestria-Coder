/**
 * Read-only view of the MCP servers each CLI knows: `claude mcp list`, `codex mcp list --json`
 * and `agy mcp list`. Only what the Integrations page shows is kept: the server's name, its kind,
 * how it connects, the host of an http server, and its status. Commands, arguments, URL paths and
 * queries, headers and environment variables are never kept, because they hold tokens.
 *
 * The parsers are pure and count the lines they cannot read (`skipped`) instead of failing, so a
 * changed output format shows up as a notice rather than as a broken page.
 */
import { redact } from './index.ts';
import { runProcess, whichBinary } from './process.ts';
import type { ProviderAdapter, ProviderId } from './types.ts';

/** `connector`: added through the account (claude.ai); `plugin`: from a plugin; `own`: configured on this machine. */
export type McpKind = 'connector' | 'plugin' | 'own';

/**
 * `connected`, `needs_sign_in`, `failed`, `not_configured`: what `claude mcp list` checked. `on`,
 * `on_signed_in`, `off`: what the Codex and Antigravity configuration says; they start no server.
 */
export type McpStatus = 'connected' | 'needs_sign_in' | 'failed' | 'not_configured' | 'on' | 'on_signed_in' | 'off' | 'unknown';

export interface McpServerInfo {
  /** The name exactly as the CLI prints it. */
  name: string;
  /** Codex and Antigravity: always `own`. */
  kind: McpKind;
  transport: 'stdio' | 'http' | null;
  /** The host only (no port, path or query), for http servers only. */
  host: string | null;
  status: McpStatus;
  /** Codex `auth_status` is `o_auth` or `not_logged_in`: the server signs in with OAuth. */
  oauth?: true;
}

export interface McpListing {
  provider: ProviderId;
  servers: McpServerInfo[];
  /** Lines or entries of the listing that could not be read. */
  skipped: number;
  /** Why the listing is missing or incomplete; absent when it was read completely. */
  error?: string;
  checkedAt: string;
}

interface ParsedMcpList {
  servers: McpServerInfo[];
  skipped: number;
}

/** Claude Code starts every server to check it, so its listing takes the longest. */
export const MCP_LIST_TIMEOUT_MS: Record<ProviderId, number> = { 'claude-code': 60_000, codex: 20_000, antigravity: 20_000 };

const MCP_LIST_ARGS: Record<ProviderId, string[]> = {
  'claude-code': ['mcp', 'list'],
  codex: ['mcp', 'list', '--json'],
  antigravity: ['mcp', 'list'],
};

/** The host of an http(s) URL, without port, credentials, path or query; null for anything else. */
export function hostOf(target: string): string | null {
  try {
    const url = new URL(target.trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname ? url.hostname : null;
  } catch {
    return null;
  }
}

/**
 * The prefix Claude Code gives a server's tools: `mcp__<server>__<tool>`. It allows a whole server
 * with `--allowedTools mcp__<server>`; characters outside letters, digits, `_` and `-` become `_`.
 */
export function claudeToolPrefix(name: string): string {
  return `mcp__${claudeNamePart(name)}`;
}

function claudeNamePart(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The `--allowedTools` value of a `TaskMcp.allow` entry: a whole server (`<server>`) is
 * `mcp__<server>`, one of its tools (`<server>/<tool>`) is `mcp__<server>__<tool>`, both parts
 * changed the way Claude Code changes them. A tool name never holds `/`, so the tool is what follows
 * the last one.
 */
export function claudeToolId(entry: string): string {
  const slash = entry.lastIndexOf('/');
  if (slash === -1) return claudeToolPrefix(entry);
  return `${claudeToolPrefix(entry.slice(0, slash))}__${claudeNamePart(entry.slice(slash + 1))}`;
}

/** A Codex server name that can stand as a bare TOML key in `-c mcp_servers.<name>.enabled=false`. */
export function isBareTomlKey(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name);
}

/**
 * A Codex plugin id (`<plugin>@<marketplace>`) that `-c plugins.<id>.enabled=false` can name. Codex
 * splits a `-c` key at every dot and reads no quotes: on codex 0.155.0 (2026-10-19) the quoted form
 * `plugins."<id>".enabled=false` is taken without an error and switches nothing off.
 */
export function isCodexPluginKey(id: string): boolean {
  return /^[A-Za-z0-9_-]+@[A-Za-z0-9_-]+$/.test(id);
}

const NO_SERVERS = /^No MCP servers configured/;

// --- claude mcp list ---------------------------------------------------------------------------
// `<name>: <target> - <status>`, for example
//   claude.ai Gmail: https://gmail.example.test/mcp - ✔ Connected
//   plugin:data:snowflake:  (HTTP) - - Not configured
//   aws-mcp: uvx mcp-proxy-for-aws@latest https://a.example.test/mcp - ✘ Failed to connect — -32602

/** The status starts at the first " - " that is followed by a status mark; failure text after it may hold anything. */
const CLAUDE_STATUS_SEPARATOR = / - (?=[✔!✘-](?:\s|$))/;

const CLAUDE_STATUSES: ReadonlyArray<readonly [prefix: string, status: McpStatus]> = [
  ['✔ Connected', 'connected'],
  ['! Needs authentication', 'needs_sign_in'],
  ['✘ Failed', 'failed'],
  ['- Not configured', 'not_configured'],
];

function parseClaudeLine(line: string): McpServerInfo | null {
  // Names may hold ":" (plugin:data:snowflake) but never ": ".
  const nameEnd = line.indexOf(': ');
  if (nameEnd < 1) return null;
  // From the space after the colon on, so a target that is empty still has the " - " in front of the status.
  const rest = line.slice(nameEnd + 1);
  const separator = CLAUDE_STATUS_SEPARATOR.exec(rest);
  if (!separator) return null;
  const name = line.slice(0, nameEnd);
  const statusText = rest.slice(separator.index + separator[0].length).trim();
  const listed = rest.slice(0, separator.index).trim();
  // A stdio command may hold URLs (`uvx mcp-proxy https://…`); only a target that is one, or is marked, is http.
  const http = listed.endsWith('(HTTP)') || /^https?:\/\//i.test(listed);
  const target = listed.replace(/\s*\(HTTP\)$/, '');
  return {
    name,
    kind: name.startsWith('claude.ai ') ? 'connector' : name.startsWith('plugin:') ? 'plugin' : 'own',
    transport: http ? 'http' : target ? 'stdio' : null,
    host: http ? hostOf(target) : null,
    status: CLAUDE_STATUSES.find(([prefix]) => statusText.startsWith(prefix))?.[1] ?? 'unknown',
  };
}

export function parseClaudeMcpList(stdout: string): ParsedMcpList {
  const servers: McpServerInfo[] = [];
  let skipped = 0;
  for (const line of stdout.split('\n').map((l) => l.trim())) {
    if (!line || line === 'Checking MCP server health…' || NO_SERVERS.test(line)) continue;
    const server = parseClaudeLine(line);
    if (server) servers.push(server);
    else skipped++;
  }
  return { servers, skipped };
}

// --- codex mcp list --json ---------------------------------------------------------------------
// One JSON array. Only `name`, `enabled`, `auth_status` and `transport.type`/`transport.url` are
// read; `env`, `http_headers` and the rest of `transport` hold tokens and are never touched.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codexServer(entry: unknown): McpServerInfo | null {
  if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name) return null;
  const transport = isRecord(entry.transport) ? entry.transport : {};
  const http = transport.type === 'streamable_http';
  const oauth = entry.auth_status === 'o_auth' || entry.auth_status === 'not_logged_in';
  const status: McpStatus =
    entry.enabled === false ? 'off'
    : entry.enabled !== true ? 'unknown'
    : entry.auth_status === 'not_logged_in' ? 'needs_sign_in'
    : entry.auth_status === 'o_auth' ? 'on_signed_in'
    : 'on';
  return {
    name: entry.name,
    kind: 'own',
    transport: transport.type === 'stdio' ? 'stdio' : http ? 'http' : null,
    host: http && typeof transport.url === 'string' ? hostOf(transport.url) : null,
    status,
    ...(oauth ? { oauth: true as const } : {}),
  };
}

export function parseCodexMcpList(stdout: string): ParsedMcpList {
  let entries: unknown;
  try {
    entries = JSON.parse(stdout);
  } catch {
    return { servers: [], skipped: 1 };
  }
  if (!Array.isArray(entries)) return { servers: [], skipped: 1 };
  const servers: McpServerInfo[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const server = codexServer(entry);
    if (server) servers.push(server);
    else skipped++;
  }
  return { servers, skipped };
}

// --- agy mcp list ------------------------------------------------------------------------------
// A text table; the COMMAND/URL column holds single spaces, and STATUS can touch it by one space:
//   NAME            TYPE   STATUS   COMMAND/URL
//   sentry          stdio  disabled npx -y @sentry/mcp-server

interface AgyColumns {
  type: number;
  status: number;
  target: number;
}

function agyColumns(line: string): AgyColumns | null {
  const columns = { type: line.indexOf('TYPE'), status: line.indexOf('STATUS'), target: line.indexOf('COMMAND/URL') };
  return line.startsWith('NAME') && columns.type > 0 && columns.status > columns.type && columns.target > columns.status ? columns : null;
}

/** name, type, status, target of one row: by the header's column offsets, or by gaps when the line is shorter than them. */
function agyCells(line: string, columns: AgyColumns): string[] {
  if (line.length >= columns.target) {
    return [line.slice(0, columns.type), line.slice(columns.type, columns.status), line.slice(columns.status, columns.target), line.slice(columns.target)].map((cell) => cell.trim());
  }
  const [name = '', type = '', ...rest] = line.trim().split(/ {2,}/);
  const [status = '', ...target] = rest.join('  ').split(' ');
  return [name, type, status, target.join(' ').trim()];
}

function agyServer(line: string, columns: AgyColumns): McpServerInfo | null {
  const [name = '', type = '', status = '', target = ''] = agyCells(line, columns);
  if (!name || !/^\S+$/.test(type) || !/^\S+$/.test(status)) return null;
  const http = type === 'http';
  return {
    name,
    kind: 'own',
    transport: type === 'stdio' ? 'stdio' : http ? 'http' : null,
    host: http ? hostOf(target) : null,
    status: status === 'enabled' ? 'on' : status === 'disabled' ? 'off' : 'unknown',
  };
}

export function parseAntigravityMcpList(stdout: string): ParsedMcpList {
  const servers: McpServerInfo[] = [];
  let skipped = 0;
  let columns: AgyColumns | null = null;
  for (const line of stdout.split('\n').map((l) => l.trimEnd())) {
    if (!line.trim() || NO_SERVERS.test(line.trim())) continue;
    if (!columns) {
      columns = agyColumns(line);
      if (!columns) skipped++; // something before the header
      continue;
    }
    const server = agyServer(line, columns);
    if (server) servers.push(server);
    else skipped++;
  }
  return { servers, skipped };
}

// --- running the CLI ---------------------------------------------------------------------------

const PARSERS: Record<ProviderId, (stdout: string) => ParsedMcpList> = {
  'claude-code': parseClaudeMcpList,
  codex: parseCodexMcpList,
  antigravity: parseAntigravityMcpList,
};

/**
 * The MCP servers the installed CLI lists. A missing CLI, a failure or a timeout gives no servers
 * and an `error`; lines that could not be read give the servers that could, and an `error` that
 * counts the rest. Starts no model run, so it never consumes quota (Claude Code does start each
 * MCP server to check it). `overrides` go before the list command (Codex's `-c key=value`), so the
 * listing shows whether the CLI starts with them; the error names the command without them.
 */
export async function listMcp(adapter: ProviderAdapter, cwd: string, options: { timeoutMs?: number; overrides?: string[]; run?: typeof runProcess } = {}): Promise<McpListing> {
  const checkedAt = new Date().toISOString();
  const failed = (error: string): McpListing => ({ provider: adapter.id, servers: [], skipped: 0, error, checkedAt });
  const binaryPath = await whichBinary(adapter.binary);
  if (!binaryPath) return failed(`${adapter.binary} not found on PATH`);
  const args = MCP_LIST_ARGS[adapter.id];
  const command = [adapter.binary, ...args].join(' ');
  const run = await (options.run ?? runProcess)(binaryPath, [...(options.overrides ?? []), ...args], { cwd, timeoutMs: options.timeoutMs ?? MCP_LIST_TIMEOUT_MS[adapter.id] });
  if (run.timedOut) return failed(`${command} timed out`);
  if (run.exitCode !== 0) {
    // Only stderr: stdout holds the listing, whose lines carry commands, arguments and tokens, and the error is shown.
    // URLs are dropped as well, since their queries carry tokens that `redact` does not know.
    const said = redact(run.stderr.trim().split('\n').at(-1) ?? '').replace(/\bhttps?:\/\/\S+/gi, '<url>');
    return failed(`${command} exited with ${run.exitCode ?? run.signal}${said ? `: ${said}` : ''}`.slice(0, 200));
  }
  const { servers, skipped } = PARSERS[adapter.id](run.stdout);
  return { provider: adapter.id, servers, skipped, ...(skipped ? { error: `${skipped} lines could not be read` } : {}), checkedAt };
}
