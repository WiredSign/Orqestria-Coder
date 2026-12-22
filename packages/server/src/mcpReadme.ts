/**
 * Filling the add-MCP-server form from a GitHub repository's README, for when the official registry
 * has nothing for it. The README is fetched, one read-only CLI run reads it, and what the run answers
 * becomes a form (McpServerSpec) for the person to review.
 *
 * The README, and so the answer, is untrusted text: it fills the form and nothing else. Nothing here
 * runs, installs or follows what it says, and the run that reads it cannot do anything either:
 *  - Claude Code gets no MCP config, which the adapter turns into `--safe-mode` (no MCP server at all).
 *  - Codex gets every enabled server of a fresh listing switched off for the run, a server a Codex
 *    plugin brings with its plugin. If that listing cannot be read in full, a server cannot be
 *    switched off, or Codex does not start with these overrides or still lists a server on with
 *    them, Codex is not used.
 *  - Antigravity runs in an isolated disposable home with an empty MCP configuration (`mcpServers: {}`).
 *  - The run is read-only and has 120 s; the README sits in a data fence in the prompt.
 *
 * Nothing hidden is ever pre-filled: header and environment values are always empty, and so is an
 * argument marked secret (it keeps its place and its mark). The spec must pass `validateSpec`, and
 * is otherwise thrown away, so a hostile README cannot put a flag or shell syntax into a command.
 *
 * Neither the README nor the answer is logged or kept. Errors are codes: the UI words them.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { adapters, codexMcpArgs, codexPluginServers, isBareTomlKey, isCodexPluginKey, listMcp, validateSpec, type McpServerSpec, type ProviderId } from '@orqestria/providers';
import { cortexAgent } from './chat.ts';
import type { ExecutionBackend, RunMcp } from './execution/backend.ts';
import { formName, plainLine, type FetchLike } from './mcpRegistry.ts';
import type { ProviderHealthService } from './providerHealth.ts';
import { data, withWebRule } from './workflow/prompts.ts';

/** Per file: GitHub answers within this, and the body has been read, or it did not answer. */
export const README_TIMEOUT_MS = 10_000;
export const README_MAX_BYTES = 200 * 1024;
/** The CLI run is stopped after this. */
export const EXTRACT_TIMEOUT_MS = 120_000;

export type ReadmeFillError = 'not_github' | 'not_found' | 'too_large' | 'unreachable' | 'no_cli' | 'unreadable';
export type ReadmeFill = { spec: McpServerSpec } | { error: ReadmeFillError };

// ---------------------------------------------------------------------------------------------------
// What the person typed

// `github.com/<owner>/<repo>` and nothing else in front of it; whatever follows the repo (`/tree/main/x`, `?tab=`, `#install`) is ignored.
const GITHUB_LINK = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)(?:[/?#].*)?$/i;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

interface Repo {
  owner: string;
  repo: string;
}

function githubRepo(input: string): Repo | null {
  const match = GITHUB_LINK.exec(input.trim());
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!.replace(/\.git$/i, '');
  const plain = (segment: string) => SEGMENT.test(segment) && segment !== '.' && segment !== '..';
  return plain(owner) && plain(repo) ? { owner, repo } : null;
}

const rawUrl = ({ owner, repo }: Repo, file: string) => `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`;

/** The address of the repository's README.md for `github.com/<owner>/<repo>` (scheme, `www.`, `.git`, a slash or a path after it are fine); null for anything else. */
export function readmeUrl(input: string): string | null {
  const repo = githubRepo(input);
  return repo ? rawUrl(repo, 'README.md') : null;
}

// ---------------------------------------------------------------------------------------------------
// Fetching the README

type Fetched = { kind: 'ok'; text: string } | { kind: 'missing' } | { kind: 'too_large' } | { kind: 'failed' };

const realFetch: FetchLike = (url, init) => fetch(url, init);

/** The Content-Length a response declares; NaN when it declares none (the fetch type does not promise headers). */
function declaredLength(response: object): number {
  const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers;
  const value = headers?.get?.('content-length');
  return value ? Number(value) : Number.NaN;
}

/** One GET, abandoned (and its signal aborted) after the time limit, whether the fetch or the body is what stalls. */
async function getText(url: string, http: FetchLike): Promise<Fetched> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('expired');
    }, README_TIMEOUT_MS);
  });
  const answer = (async (): Promise<Fetched> => {
    const response = await http(url, { signal: controller.signal, headers: { accept: 'text/plain' } });
    if (response.status === 404) return { kind: 'missing' };
    if (!response.ok) return { kind: 'failed' };
    if (declaredLength(response) > README_MAX_BYTES) return { kind: 'too_large' };
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > README_MAX_BYTES) return { kind: 'too_large' };
    // A README with nothing in it is no README.
    return text.trim() ? { kind: 'ok', text } : { kind: 'missing' };
  })().catch((): Fetched => ({ kind: 'failed' }));
  try {
    const first = await Promise.race([answer, expired]);
    return first === 'expired' ? { kind: 'failed' } : first;
  } finally {
    clearTimeout(timer);
  }
}

/** `README.md`, then `readme.md`. An answer that is neither a file nor a 404 ends it: GitHub did not answer. */
async function fetchReadme(repo: Repo, http: FetchLike): Promise<{ text: string } | { error: 'not_found' | 'too_large' | 'unreachable' }> {
  for (const file of ['README.md', 'readme.md']) {
    const fetched = await getText(rawUrl(repo, file), http);
    if (fetched.kind === 'ok') return { text: fetched.text };
    if (fetched.kind === 'too_large') return { error: 'too_large' };
    if (fetched.kind === 'failed') return { error: 'unreachable' };
  }
  return { error: 'not_found' };
}

// ---------------------------------------------------------------------------------------------------
// Picking the CLI

export type Cli = { provider: 'claude-code' } | { provider: 'codex' | 'antigravity'; mcp: RunMcp };

export const ANTIGRAVITY_CONFINED_MCP: RunMcp = {
  antigravity: { images: false, context7: false, servers: {} },
  requireIsolatedHome: true,
};

export interface ReadmeDeps {
  backend: ExecutionBackend;
  providers: ProviderHealthService;
  /** Runtime scheduling admission; standalone callers may have no scheduler. */
  available?: (provider: ProviderId) => boolean;
  fetch?: FetchLike;
  list?: typeof listMcp;
  /** Where the run starts and Codex's servers are listed: an empty folder of the run's own (inFreshFolder). */
  cwd: string;
  /** The person's home, whose Codex plugin files tell which plugin brings which server (codexPluginServers). */
  home: string;
}

/** What choosing the CLI needs of the deps: the README fill and the Agent Hub's ideas confine their run the same way. */
export type CliChoiceDeps = Pick<ReadmeDeps, 'providers' | 'list' | 'cwd' | 'home' | 'available'>;

/**
 * Claude Code when it is installed and not signed out (it needs no setup to be confined), else Codex
 * with every server of a fresh listing that is not off switched off for the run, else Antigravity in
 * an isolated disposable home with an empty MCP configuration, else nobody. A server a Codex plugin
 * brings takes no `mcp_servers.<name>` override (Codex refuses to start), so its plugin goes off
 * whole (`disablePlugins`); any other server goes off by its name. Codex is also out when the listing
 * is missing or incomplete, an enabled server cannot be switched off (`mcp_servers.<name>.enabled=false`
 * takes bare keys only, a plugin needs an id isCodexPluginKey takes), or Codex, listed again with the
 * run's overrides, does not start or still lists a server on. A provider the caller says is not
 * `available` (it is held, say) counts as not installed. Runtime admission and any narrower
 * per-call capability restriction both apply; a capability never overrides the person's pause.
 */
export async function chooseCli(d: CliChoiceDeps, available: (provider: ProviderId) => boolean = () => true): Promise<Cli | null> {
  const health = await d.providers.get().catch(() => []);
  const usable = (provider: ProviderId) => d.available?.(provider) !== false && available(provider) && health.some((h) => h.provider === provider && h.installed
    && (h.auth.state === 'logged_in' || h.auth.state === 'unknown'));
  if (usable('claude-code')) return { provider: 'claude-code' };
  if (usable('codex')) {
    const list = d.list ?? listMcp;
    const listing = await list(adapters.codex, d.cwd).catch(() => null);
    if (listing && !listing.error) {
      const enabled = new Set(listing.servers.filter((s) => s.status !== 'off').map((s) => s.name));
      const plugins = Object.entries(codexPluginServers(d.home));
      const fromPlugins = new Set(plugins.flatMap(([, names]) => names));
      const disable = [...enabled].filter((name) => !fromPlugins.has(name));
      // Every plugin that brings an enabled server: one left on would still bring it.
      const disablePlugins = plugins.filter(([, names]) => names.some((name) => enabled.has(name))).map(([id]) => id);
      if (disable.every(isBareTomlKey) && disablePlugins.every(isCodexPluginKey)) {
        const mcp: RunMcp = { disable, ...(disablePlugins.length ? { disablePlugins } : {}) };
        if (!disable.length && !disablePlugins.length) return { provider: 'codex', mcp };
        const checked = await list(adapters.codex, d.cwd, { overrides: codexMcpArgs(mcp) }).catch(() => null);
        if (checked && !checked.error && checked.servers.every((s) => s.status === 'off')) return { provider: 'codex', mcp };
      }
    }
  }
  if (usable('antigravity')) return { provider: 'antigravity', mcp: ANTIGRAVITY_CONFINED_MCP };
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Asking the model

// The model reads this, nobody else: it is not translated.
const INSTRUCTION =
  'From the README below, extract how to add this MCP server. Answer with JSON only, in this shape: { "name", "description", "kind": "remote"|"local", "url", "headers": [{"name"}], "command", "args": [{"value","secret"}], "env": [{"name"}] }. Never include secret values. If the README shows no MCP install, answer {}.'; // i18n-ignore: model input, not translated

/**
 * The model's answer text, or null when the run failed or did not finish in time. The signal is
 * aborted at the limit; the wait ends then as well, in case a backend does not obey it.
 */
async function extract(d: ReadmeDeps, cli: Cli, readme: string): Promise<string | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, EXTRACT_TIMEOUT_MS);
  });
  const run = (async () =>
    d.backend.run({
      agent: cortexAgent(cli.provider),
      model: null,
      mode: 'read_only',
      cwd: d.cwd,
      prompt: withWebRule(`${INSTRUCTION}\n\n${data('README', readme)}`, cli.provider, false),
      role: 'lead',
      phase: 'chat',
      signal: controller.signal,
      // Claude: no MCP at all (safe mode). Codex and Antigravity: everything it has, off, and its web search too.
      ...(cli.provider === 'claude-code' ? {} : { mcp: cli.mcp }),
      webSearch: false,
    }))()
    .then((result) => (result.ok && result.answer?.trim() ? result.answer : null))
    .catch(() => null);
  try {
    return await Promise.race([run, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------
// Reading the answer

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The JSON object in the answer: the answer itself, the inside of a code fence, or what lies between
 * its first `{` and last `}`. The first reading that is JSON decides, so a list is not searched for an object.
 */
export function jsonObjectIn(answer: string): Json | null {
  const candidates = [answer.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(answer);
  if (fenced) candidates.push(fenced[1]!.trim());
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open !== -1 && close > open) candidates.push(answer.slice(open, close + 1));
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue; // Not JSON: the next reading.
    }
    return isRecord(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The text with its brackets balanced: a `}` or `]` outside a string that does not match the innermost
 * open bracket is left out, and the brackets still open at the end are closed, unless the text ends
 * inside a string. JSON a model closed once too often (every object twice, say), or whose last `]}`
 * it left off, then reads as it was meant; valid JSON comes back as it is. For answers whose every
 * field is checked after reading, not for a decision.
 */
export function balancedBrackets(text: string): string {
  const open: string[] = [];
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      // An escaped character is part of the string, a quote included.
      out += ch === '\\' ? ch + (text[++i] ?? '') : ch;
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') open.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (open.at(-1) !== ch) continue;
      open.pop();
    }
    out += ch;
  }
  return inString ? out : out + open.reverse().join('');
}

/** Header or environment rows: only the names (a row is an object with a `name`, or the name itself), every value empty. None for a list left out or null; null when a row is neither. */
function namedRows(raw: unknown): Array<{ name: string; value: string }> | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: Array<{ name: string; value: string }> = [];
  for (const row of raw) {
    const name = typeof row === 'string' ? row : isRecord(row) ? row.name : undefined;
    if (typeof name !== 'string') return null;
    out.push({ name, value: '' });
  }
  return out;
}

/** Arguments in order (none for a list left out or null). A row marked secret keeps its place and mark and loses its value. Null when a row is no argument. */
function argumentRows(raw: unknown): Array<{ value: string; secret?: boolean }> | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: Array<{ value: string; secret?: boolean }> = [];
  for (const row of raw) {
    if (typeof row === 'string') {
      out.push({ value: row });
      continue;
    }
    if (!isRecord(row)) return null;
    // A model may write the mark as a word, or as anything else; a secret is not given the benefit of the doubt.
    if (row.secret !== undefined && row.secret !== false && row.secret !== 'false') {
      out.push({ value: '', secret: true });
      continue;
    }
    if (typeof row.value === 'string') out.push({ value: row.value });
    else if (typeof row.value === 'number') out.push({ value: String(row.value) });
    else return null;
  }
  return out;
}

/** The form for the answer, or null when it is no install or does not pass `validateSpec`. `repo` names a server whose answer has no usable name. */
function specFrom(answer: Json | null, repo: string): McpServerSpec | null {
  if (!answer) return null;
  const name = formName(typeof answer.name === 'string' ? answer.name : '') || formName(repo);
  const description = plainLine(answer.description);
  const base = { name, ...(description ? { description } : {}) };

  let spec: McpServerSpec;
  if (answer.kind === 'remote') {
    const headers = namedRows(answer.headers);
    if (typeof answer.url !== 'string' || !headers) return null;
    spec = { ...base, kind: 'remote', url: answer.url.trim(), headers };
  } else if (answer.kind === 'local') {
    const args = argumentRows(answer.args);
    const env = namedRows(answer.env);
    if (typeof answer.command !== 'string' || !args || !env) return null;
    spec = { ...base, kind: 'local', command: answer.command.trim(), args, env };
  } else {
    return null;
  }
  return validateSpec(spec).length === 0 ? spec : null;
}

// ---------------------------------------------------------------------------------------------------

/**
 * Fills the form from the README of the GitHub repository the person typed. `{ spec }` has every
 * secret empty and has passed `validateSpec`; otherwise the error says what stopped it:
 * `not_github` (not a repository link), `not_found` (no README), `too_large` (over 200 KB),
 * `unreachable` (GitHub did not answer in time), `no_cli` (no CLI to read it with) and `unreadable`
 * (the run failed or timed out, or the README shows no install this form can take).
 */
export async function readmeFill(d: ReadmeDeps, input: string): Promise<ReadmeFill> {
  const repo = githubRepo(input);
  if (!repo) return { error: 'not_github' };
  const readme = await fetchReadme(repo, d.fetch ?? realFetch);
  if ('error' in readme) return readme;
  const cli = await chooseCli(d);
  if (!cli) return { error: 'no_cli' };
  const answer = await extract(d, cli, readme.text);
  const spec = answer === null ? null : specFrom(jsonObjectIn(answer), repo.repo);
  return spec ? { spec } : { error: 'unreadable' };
}

/**
 * Runs `task` in a fresh, empty folder of its own under `root` (created for it, 0700, and removed
 * afterwards, whatever happens): the README run starts there, and Codex is listed there for the
 * servers to switch off, so a hostile README that tells the model to read files finds nothing to read.
 */
export async function inFreshFolder<T>(root: string, task: (cwd: string) => Promise<T>): Promise<T> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(root, 'run-'));
  try {
    return await task(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
