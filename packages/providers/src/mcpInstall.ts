/**
 * Installing an MCP server through a CLI's own `mcp add`: what a person describes (a spec), the
 * checks that spec must pass before anything runs, and the exact argv of each CLI's add and remove
 * command. Pure: nothing here starts a process or reads a file.
 *
 * The argv is what the CLI is started with, one element per argument, never a shell string.
 * `previewCommand` shows the same argv as text for the person to read: header values, environment
 * values, arguments marked secret and a URL's query and fragment are shown as `••••`, since they hold tokens.
 */
import type { ProviderId } from './types.ts';

/** What the person describes for one server; Orqestria passes it on to the CLI. The lists may be read-only. */
export interface McpServerSpec {
  /** The name the CLI lists the server under. */
  name: string;
  description?: string;
  /** `remote`: an http server at `url`. `local`: a process the CLI starts (`command` and `args`). */
  kind: 'remote' | 'local';
  /** Remote only. */
  url?: string;
  /** Remote only. The values are secrets. */
  headers?: ReadonlyArray<{ name: string; value: string }>;
  /** Local only: one executable word. */
  command?: string;
  /** Local only. */
  args?: ReadonlyArray<{ value: string; secret?: boolean }>;
  /** Local only. The values are secrets. */
  env?: ReadonlyArray<{ name: string; value: string }>;
  /** Claude Code only: where it keeps the server. `local` is private to the project. Default `user`. */
  claudeScope?: 'user' | 'local';
}

export type SpecProblem =
  | 'name'
  | 'url'
  | 'command'
  | 'header_name'
  | 'env_name'
  | 'missing_url'
  | 'missing_command'
  | 'description_too_long'
  | 'control_chars';

export const MCP_DESCRIPTION_MAX_LENGTH = 500;

/** Shown in place of every value that holds a secret. */
const MASK = '••••';

/**
 * A server name the CLIs take as one word: letters, digits, `_` and `-`, at most 64, never starting
 * with `-` (the CLIs would read it as one of their own flags).
 */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
// One executable word: path and package characters only, no shell syntax, nothing a flag could start with.
const COMMAND = /^(?!-)[A-Za-z0-9_./@+~-]+$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const BINARY: Record<ProviderId, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };

/** https anywhere, http only to this machine. No credentials in the URL: they would be shown and kept. */
function isAllowedUrl(value: string): boolean {
  // The scheme's slashes spelled out and no backslash or space, so every parser reads the same host.
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
}

/** Every text of the spec that ends up in the CLI's argv. */
function argvTexts(spec: McpServerSpec): string[] {
  if (spec.kind === 'remote') {
    return [spec.name, spec.url ?? '', ...(spec.headers ?? []).flatMap((h) => [h.name, h.value])];
  }
  return [spec.name, spec.command ?? '', ...(spec.args ?? []).map((a) => a.value), ...(spec.env ?? []).flatMap((e) => [e.name, e.value])];
}

/** What is wrong with the spec, each problem once; empty when it may be installed. */
export function validateSpec(spec: McpServerSpec): SpecProblem[] {
  const problems = new Set<SpecProblem>();
  if (!MCP_SERVER_NAME.test(spec.name)) problems.add('name');
  if ((spec.description?.length ?? 0) > MCP_DESCRIPTION_MAX_LENGTH) problems.add('description_too_long');
  if (spec.kind === 'remote') {
    if (!spec.url?.trim()) problems.add('missing_url');
    else if (!isAllowedUrl(spec.url)) problems.add('url');
    if ((spec.headers ?? []).some((h) => !FIELD_NAME.test(h.name))) problems.add('header_name');
  } else {
    if (!spec.command?.trim()) problems.add('missing_command');
    else if (!COMMAND.test(spec.command)) problems.add('command');
    if ((spec.env ?? []).some((e) => !FIELD_NAME.test(e.name))) problems.add('env_name');
  }
  if (argvTexts(spec).some((text) => CONTROL_CHARS.test(text))) problems.add('control_chars');
  return [...problems];
}

/** `docker` itself, or a path to it. */
const isDocker = (command: string | undefined): boolean => command === 'docker' || (command?.endsWith('/docker') ?? false);

/**
 * `docker run`'s options without the `-e NAME` (or `--env NAME`) pairs of `unset`: docker would pass
 * on the host's own variable of that name. Only the options before the image are docker's; the scan
 * stops at the first word that is not a flag (the image, or a flag's value it cannot tell apart).
 */
function withoutForwarded(args: ReadonlyArray<{ value: string; secret?: boolean }>, unset: ReadonlySet<string>): ReadonlyArray<{ value: string; secret?: boolean }> {
  if (args[0]?.value !== 'run') return args;
  const kept = [args[0]];
  let i = 1;
  for (; i < args.length; i++) {
    const { value } = args[i]!;
    if ((value === '-e' || value === '--env') && i + 1 < args.length) {
      if (!unset.has(args[i + 1]!.value)) kept.push(args[i]!, args[i + 1]!);
      i++;
      continue;
    }
    if (!value.startsWith('-')) break;
    kept.push(args[i]!);
  }
  return [...kept, ...args.slice(i)];
}

/**
 * The spec without the header and environment rows whose value is empty (exactly `''`): the person
 * left them unset, so they are not passed to the CLI at all. A `docker run` command also loses the
 * `-e NAME` of such a row, or docker would pass on the host's own variable of that name. Everything
 * else stays as it is; the spec given is not changed.
 */
export function withoutEmptyValues(spec: McpServerSpec): McpServerSpec {
  const cleaned: McpServerSpec = { ...spec };
  if (spec.headers) cleaned.headers = spec.headers.filter((header) => header.value !== '');
  if (spec.env) {
    const env = spec.env.filter((variable) => variable.value !== '');
    cleaned.env = env;
    const unset = new Set(spec.env.filter((variable) => variable.value === '').map((variable) => variable.name));
    for (const variable of env) unset.delete(variable.name);
    if (spec.kind === 'local' && spec.args && unset.size > 0 && isDocker(spec.command)) cleaned.args = withoutForwarded(spec.args, unset);
  }
  return cleaned;
}

/** Codex takes a remote server by its URL alone; it has no flag for headers. */
export function installSupport(provider: ProviderId, spec: McpServerSpec): { ok: true } | { ok: false; reason: 'codex_headers' } {
  if (provider === 'codex' && spec.kind === 'remote' && (spec.headers?.length ?? 0) > 0) return { ok: false, reason: 'codex_headers' };
  return { ok: true };
}

/**
 * The URL with its query and its fragment each shown as `••••` (they can hold tokens), so the shown
 * command keeps the URL's shape; a `?` after the `#` is part of the fragment.
 */
function maskUrl(url: string): string {
  const hash = url.indexOf('#');
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const query = beforeHash.indexOf('?');
  const shown = query === -1 ? beforeHash : `${beforeHash.slice(0, query + 1)}${MASK}`;
  return hash === -1 ? shown : `${shown}#${MASK}`;
}

function required(value: string | undefined, what: string): string {
  if (!value) throw new Error(`The MCP server spec has no ${what}`); // i18n-ignore: a caller bug, shown to nobody
  return value;
}

/** The argv after the binary; `masked` swaps every secret for `••••` and changes nothing else. */
function buildAdd(provider: ProviderId, spec: McpServerSpec, masked: boolean): string[] {
  const secret = (value: string) => (masked ? MASK : value);
  const flagged = (flag: string, items: ReadonlyArray<{ name: string; value: string }>, join: string) =>
    items.flatMap((item) => [flag, `${item.name}${join}${secret(item.value)}`]);

  if (spec.kind === 'remote') {
    const url = required(spec.url, 'url');
    const shownUrl = masked ? maskUrl(url) : url;
    const headers = spec.headers ?? [];
    if (provider === 'claude-code') {
      return ['mcp', 'add', '-s', spec.claudeScope ?? 'user', '--transport', 'http', spec.name, shownUrl, ...flagged('-H', headers, ': ')];
    }
    if (provider === 'antigravity') {
      return ['mcp', 'add', ...flagged('--header', headers, ': '), spec.name, shownUrl];
    }
    if (headers.length > 0) throw new Error('Codex cannot add a remote MCP server with headers; check installSupport first'); // i18n-ignore: a caller bug, shown to nobody
    return ['mcp', 'add', spec.name, '--url', shownUrl];
  }

  const command = required(spec.command, 'command');
  const args = (spec.args ?? []).map((arg) => (arg.secret ? secret(arg.value) : arg.value));
  const env = spec.env ?? [];
  if (provider === 'claude-code') {
    // Its `-e` takes any number of values, so a name after it would be read as one more: the name goes first.
    return ['mcp', 'add', '-s', spec.claudeScope ?? 'user', spec.name, ...flagged('-e', env, '='), '--', command, ...args];
  }
  return ['mcp', 'add', ...flagged('--env', env, '='), spec.name, '--', command, ...args];
}

/**
 * The argv after the binary that adds the server. Expects a spec that passed `validateSpec`, and
 * for Codex one that `installSupport` accepted; a Codex remote server with headers throws.
 */
export function addArgs(provider: ProviderId, spec: McpServerSpec): string[] {
  return buildAdd(provider, spec, false);
}

/** The argv after the binary that removes a server; Claude Code removes from `claudeScope`, default `user`. */
export function removeArgs(provider: ProviderId, name: string, claudeScope?: 'user' | 'local'): string[] {
  return provider === 'claude-code' ? ['mcp', 'remove', '-s', claudeScope ?? 'user', name] : ['mcp', 'remove', name];
}

/** A token as a person reads it: bare when it is plain, otherwise in double quotes (`"K: ••••"`). */
function quoteForReading(token: string): string {
  if (/^[A-Za-z0-9_@%+=:,./•-]+$/.test(token)) return token;
  return `"${token.replace(/["\\$`]/g, '\\$&')}"`;
}

/** The binary and the add argv as one line of text, with every secret shown as `••••`. For reading, not for running. */
export function previewCommand(provider: ProviderId, spec: McpServerSpec): string {
  return [BINARY[provider], ...buildAdd(provider, spec, true)].map(quoteForReading).join(' ');
}
