/**
 * Filling the add-MCP-server form from the official MCP registry. The person types a word or pastes
 * a GitHub link; this asks the registry and turns each entry into form options (McpServerSpec), a
 * remote server first and then the packages that can be started from a command.
 *
 * What the registry says is untrusted text: it fills the form and nothing else. Nothing here runs,
 * installs or follows what an entry says about how to run it (its runtime hints, runtime arguments,
 * package registry URLs and bundles are all ignored). The person reads the form, edits it and sees the
 * exact command before anything is installed. Still, an option only appears if its spec passes
 * `validateSpec` and its package names, versions, variable names and flags look like what they claim
 * to be, so a hostile entry cannot smuggle a flag or shell syntax into the command.
 *
 * Nothing hidden is ever pre-filled. A header or environment value from the registry is always empty:
 * the form shows those values as password inputs and the preview masks them, so a default the person
 * never saw (`NODE_OPTIONS`, `PIP_INDEX_URL`, `LD_PRELOAD`) would run unseen. An argument or a URL
 * variable takes a plain default, which the preview shows, unless it is marked secret or is a
 * `{template}`; a required secret argument comes out empty and keeps `secret: true`.
 *
 * No database and no runtime: the module only needs a fetch, which the caller can inject.
 * Nothing in it is shown to a person as text; the UI words each option's `kind` itself.
 */
import { MCP_DESCRIPTION_MAX_LENGTH, validateSpec, type McpServerSpec } from '@orqestria/providers';

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1';
/** The registry is slow (a search measured 32 s): this is per request, and reading the answer counts. */
export const REGISTRY_TIMEOUT_MS = 45_000;
const MAX_HITS = 5;
const MAX_NAME_LENGTH = 64;

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Where an option runs from: the registry's own words for it, which the UI translates. */
export type RegistryOptionKind = 'remote' | 'npm' | 'pypi' | 'oci';

export interface RegistryOption {
  kind: RegistryOptionKind;
  /** Ready for the form. Every secret is empty; a remote option has `headers`, a package option `args` and `env`. */
  spec: McpServerSpec;
}

export interface RegistryHit {
  /** The registry's name for the server, e.g. `io.github.upstash/context7`. */
  id: string;
  /** What the form calls it: the last segment of `id`, cleaned to a valid server name. */
  name: string;
  /** One plain line, at most as long as a spec's description may be; empty when the registry has none. */
  description: string;
  /** At least one. The remote servers first, then the packages, each in the registry's order. */
  options: RegistryOption[];
}

export type RegistrySearch = { hits: RegistryHit[] } | { error: 'unreachable' };

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
/** The objects of a list, whatever else is in it (or the list is). */
const records = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
/** The rows of an optional list; null when the list, or a row in it, is not an object. */
const rows = (value: unknown): Json[] | null => (value === undefined ? [] : Array.isArray(value) && value.every(isRecord) ? value : null);

// ---------------------------------------------------------------------------------------------------
// What the person typed

const GITHUB_LINK = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#].*)?$/i;

function githubRepo(input: string): { owner: string; repo: string } | null {
  const match = GITHUB_LINK.exec(input.trim());
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

/** A name or a short phrase: these characters only, at most this long. */
const PHRASE = /^[A-Za-z0-9 ._-]+$/;
const MAX_PHRASE = 100;
/** A link with a scheme (`https://…`, `ftp://…`), or one without (`host.tld/…`, a port allowed); nothing in it is whitespace. */
const SCHEME_LINK = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/;
const BARE_LINK = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?::\d{1,5})?\/\S*$/;
/** A path segment that can be a server's name. */
const SEGMENT_WORD = /^[A-Za-z][A-Za-z0-9._-]{1,40}$/;
const HOST_LABEL = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
/** The second level of a country's public suffix (`co.uk`, `com.au`, `ne.jp`): the main label is the one before it. */
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'ne', 'net', 'or', 'org']);

/** Whether a word could be a key or a token: a run of 16 or more letters and digits that has both, or 12 or more hex digits and nothing else. */
function tokenLike(word: string): boolean {
  if (/^[0-9a-f]{12,}$/i.test(word)) return true;
  return (word.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run));
}

/** The label of a host before its public suffix (`mcp.context7.com` → `context7`); null for localhost, an IP, or a label that could be a token. */
function mainLabel(hostname: string): string | null {
  if (hostname.startsWith('[') || /^[0-9.]+$/.test(hostname)) return null;
  const labels = hostname.toLowerCase().split('.').filter((label) => label !== '');
  if (labels.length < 2) return null;
  const tld = labels.at(-1)!;
  const second = labels.at(-2)!;
  const main = labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(second) ? labels.at(-3)! : second;
  return HOST_LABEL.test(main) && !tokenLike(main) ? main : null;
}

/** The word of a link: its last path segment (without `.git`) when that can be a name and is no token, else its host's main label. */
function linkWord(text: string): string | null {
  let url: URL;
  try {
    url = new URL(SCHEME_LINK.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const segment = url.pathname.split('/').filter((part) => part !== '').at(-1)?.replace(/\.git$/i, '');
  if (segment && SEGMENT_WORD.test(segment) && !tokenLike(segment)) return segment;
  return mainLabel(url.hostname);
}

/**
 * What may be sent to the public registry for what the person typed (R27b), or null for nothing:
 *  - a GitHub link: its repository's name (searchRegistry also asks for that server by name);
 *  - a name or short phrase (letters, digits, space, `.`, `_` and `-`, up to 100 characters), trimmed,
 *    unless a word of it is a flag or looks like a token (an install line or a key, not a name);
 *  - any other link, with or without a scheme: one word of it (linkWord), never its query, fragment,
 *    user info or a segment that looks like a token; none for localhost or an IP;
 *  - anything else (an install line with flags and quotes, `?`, `#`, `=`, `@`, a `:` outside a scheme): null.
 * The UI words a null and sends nothing (packages/ui/app/mcpInstall.ts mirrors these rules).
 */
export function registrySearchWord(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const repo = githubRepo(text);
  if (repo) return repo.repo;
  if (PHRASE.test(text)) {
    if (text.length > MAX_PHRASE) return null;
    return text.split(/\s+/).some((word) => word.startsWith('-') || tokenLike(word)) ? null : text;
  }
  return SCHEME_LINK.test(text) || BARE_LINK.test(text) ? linkWord(text) : null;
}

// ---------------------------------------------------------------------------------------------------
// Asking the registry

type Fetched = { kind: 'ok'; body: unknown } | { kind: 'not_found' } | { kind: 'failed' };

/** One GET, abandoned (and its signal aborted) after the time limit, whether the fetch or the body is what stalls. */
async function getJson(url: string, http: FetchLike): Promise<Fetched> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('expired');
    }, REGISTRY_TIMEOUT_MS);
  });
  const answer = (async (): Promise<Fetched> => {
    const response = await http(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (response.status === 404) return { kind: 'not_found' };
    if (!response.ok) return { kind: 'failed' };
    return { kind: 'ok', body: await response.json() };
  })().catch((): Fetched => ({ kind: 'failed' }));
  try {
    const first = await Promise.race([answer, expired]);
    return first === 'expired' ? { kind: 'failed' } : first;
  } finally {
    clearTimeout(timer);
  }
}

const realFetch: FetchLike = (url, init) => fetch(url, init);

/**
 * Searches the registry for what the person typed. For a GitHub link it first asks for the server
 * named `io.github.<owner>/<repo>`, and searches by the repository name only when the registry has no
 * such server (404) or it has nothing to offer. `{ error: 'unreachable' }` when the registry times out,
 * cannot be reached, answers with an error, or answers with something that is not its format.
 */
export async function searchRegistry(input: string, http: FetchLike = realFetch): Promise<RegistrySearch> {
  const unreachable = { error: 'unreachable' } as const;
  const query = registrySearchWord(input);
  // Nothing that can be searched: no request at all.
  if (query === null) return { hits: [] };

  const link = githubRepo(input);
  if (link) {
    const name = encodeURIComponent(`io.github.${link.owner}/${link.repo}`);
    const named = await getJson(`${REGISTRY_URL}/servers/${name}/versions/latest`, http);
    if (named.kind === 'failed') return unreachable;
    if (named.kind === 'ok') {
      // One `{ server, _meta }`, or the server itself; anything else is not the registry's answer.
      if (!isRecord(named.body) || !(isRecord(named.body.server) || typeof named.body.name === 'string')) return unreachable;
      const hit = toHit(named.body);
      if (hit) return { hits: [hit] };
    }
  }

  const found = await getJson(`${REGISTRY_URL}/servers?search=${encodeURIComponent(query)}&version=latest&limit=${MAX_HITS}`, http);
  if (found.kind !== 'ok' || !isRecord(found.body) || !Array.isArray(found.body.servers)) return unreachable;

  const hits: RegistryHit[] = [];
  const seen = new Set<string>();
  for (const item of found.body.servers) {
    const hit = toHit(item);
    if (!hit || seen.has(hit.id)) continue;
    seen.add(hit.id);
    hits.push(hit);
    if (hits.length === MAX_HITS) break;
  }
  return { hits };
}

// ---------------------------------------------------------------------------------------------------
// One registry entry

const OFFICIAL = 'io.modelcontextprotocol.registry/official';
/** A registry name is at most 200 characters; nothing in it is whitespace or a control character. */
const REGISTRY_NAME = /^[^\s\x00-\x1f\x7f]{1,200}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A flag: dashes, then a name, and maybe the "=" the registry spells when the value is part of the word. */
const FLAG = /^--?[A-Za-z0-9][A-Za-z0-9._-]*=?$/;
// A package starts with a letter or digit (or a scope's "@"), so neither npx, uvx nor docker can read it as a flag or a path.
const PACKAGE_ID = {
  npm: /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/,
  pypi: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  oci: /^[a-z0-9][a-z0-9./_:@-]*$/,
} as const;
const VERSION = /^[A-Za-z0-9._+-]+$/;

interface Base {
  name: string;
  description?: string;
}

/** The `{ server, _meta }` wrapper, or the server itself, as a hit; null when it is not active or has nothing to install. */
function toHit(item: unknown): RegistryHit | null {
  if (!isRecord(item)) return null;
  const server = isRecord(item.server) ? item.server : item;
  const official = isRecord(item._meta) ? item._meta[OFFICIAL] : undefined;
  const status = isRecord(official) ? official.status : undefined;
  if (status !== undefined && status !== 'active') return null;

  const id = server.name;
  if (typeof id !== 'string' || !REGISTRY_NAME.test(id)) return null;
  const name = formName(id);
  if (!name) return null;
  const description = plainLine(server.description);
  const base: Base = { name, ...(description ? { description } : {}) };

  const options = [...records(server.remotes).map((r) => remoteOption(r, base)), ...records(server.packages).map((p) => packageOption(p, base))].filter(
    (option): option is RegistryOption => option !== null,
  );
  return options.length > 0 ? { id, name, description, options } : null;
}

/** The last segment of the registry name, cleaned to what a server name may hold. Also used for a name read from a README. */
export function formName(registryName: string): string {
  const last = registryName.split('/').pop() ?? '';
  return last
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_NAME_LENGTH)
    .replace(/-+$/, '');
}

/** Registry text as one plain line (no control characters, runs of whitespace as one space), cut to a description's limit. Also used for a README's. */
export function plainLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ')
    .trim()
    .slice(0, MCP_DESCRIPTION_MAX_LENGTH)
    .trimEnd();
}

/** A registry default is a value only when it is plain text: a `{template}` stands for something the person supplies. */
const plainValue = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' && !/[{}]/.test(value) ? value : undefined);

/** What an argument or a URL variable is filled with, both of which the preview shows: its plain `value` or `default`, never anything for a secret. */
const defaultOf = (row: Json): string | undefined => (row.isSecret === true ? undefined : (plainValue(row.value) ?? plainValue(row.default)));

/**
 * Headers or environment variables, every value empty: the form hides those values, so none is
 * pre-filled from the registry, not even a default that is no secret. Null when a row is malformed.
 */
function inputs(raw: unknown, nameOk?: RegExp): Array<{ name: string; value: string }> | null {
  const list = rows(raw);
  if (!list) return null;
  const out: Array<{ name: string; value: string }> = [];
  for (const row of list) {
    if (typeof row.name !== 'string' || (nameOk && !nameOk.test(row.name))) return null;
    out.push({ name: row.name, value: '' });
  }
  return out;
}

/** The option when its spec passes `validateSpec` (empty secrets are fine: nothing checks a value's length). */
function checked(kind: RegistryOptionKind, spec: McpServerSpec): RegistryOption | null {
  return validateSpec(spec).length === 0 ? { kind, spec } : null;
}

// --- remotes -------------------------------------------------------------------------------------

/** `{name}` in a URL becomes that variable's plain, non-secret default; null while one is left without. */
function fillVariables(url: string, variables: unknown): string | null {
  const known = isRecord(variables) ? variables : {};
  const filled = url.replace(/\{([^{}]*)\}/g, (whole, name: string) => {
    const variable = Object.hasOwn(known, name) ? known[name] : undefined;
    return (isRecord(variable) ? defaultOf(variable) : undefined) ?? whole;
  });
  return /[{}]/.test(filled) ? null : filled;
}

function remoteOption(remote: Json, base: Base): RegistryOption | null {
  if (remote.type !== 'streamable-http' || typeof remote.url !== 'string') return null;
  const url = fillVariables(remote.url, remote.variables);
  const headers = inputs(remote.headers);
  if (url === null || !headers) return null;
  return checked('remote', { ...base, kind: 'remote', url, headers });
}

// --- packages ------------------------------------------------------------------------------------

type Arg = { value: string; secret?: boolean };

/**
 * A package's arguments as the command takes them. A fixed value or plain default is passed (a named
 * one after its flag, or in the flag's word when the registry spells the flag with a trailing "=");
 * an optional argument without one is left out. A required secret keeps its place, empty. A required
 * argument only the person could give cannot be filled in, so null: the option is dropped.
 */
function argumentList(raw: unknown): Arg[] | null {
  const list = rows(raw);
  if (!list) return null;
  const out: Arg[] = [];
  for (const arg of list) {
    const named = arg.type === 'named';
    if (!named && arg.type !== 'positional') return null;
    let flag = '';
    if (named) {
      if (typeof arg.name !== 'string' || !FLAG.test(arg.name)) return null;
      flag = arg.name;
    }
    const value = defaultOf(arg);
    if (value === undefined) {
      if (arg.isRequired !== true) continue;
      if (arg.isSecret !== true) return null;
    }
    if (named && flag.endsWith('=')) {
      if (value === undefined) return null; // a secret cannot sit in the flag's own word
      out.push({ value: `${flag}${value}` });
    } else {
      if (named) out.push({ value: flag });
      out.push(value === undefined ? { value: '', secret: true } : { value });
    }
  }
  return out;
}

/** The image reference: the identifier as it is when it already has a tag or digest, otherwise with the version as its tag. */
function imageReference(identifier: string, version: string | undefined): string {
  const last = identifier.slice(identifier.lastIndexOf('/') + 1);
  return version && !last.includes(':') && !last.includes('@') ? `${identifier}:${version}` : identifier;
}

function packageOption(pkg: Json, base: Base): RegistryOption | null {
  const type = pkg.registryType;
  if (type !== 'npm' && type !== 'pypi' && type !== 'oci') return null;
  // A package that serves over http is not started from a command.
  if (pkg.transport !== undefined && !(isRecord(pkg.transport) && pkg.transport.type === 'stdio')) return null;
  const identifier = pkg.identifier;
  if (typeof identifier !== 'string' || !PACKAGE_ID[type].test(identifier)) return null;
  const version = pkg.version === undefined || pkg.version === '' ? undefined : pkg.version;
  if (version !== undefined && (typeof version !== 'string' || !VERSION.test(version))) return null;

  const env = inputs(pkg.environmentVariables, ENV_NAME);
  const tail = argumentList(pkg.packageArguments);
  if (!env || !tail) return null;

  let command: string;
  let head: string[];
  if (type === 'npm') {
    command = 'npx';
    head = ['-y', version ? `${identifier}@${version}` : identifier];
  } else if (type === 'pypi') {
    command = 'uvx';
    head = [version ? `${identifier}==${version}` : identifier];
  } else {
    // The container only sees an environment variable that is named for it.
    command = 'docker';
    head = ['run', '-i', '--rm', ...env.flatMap((e) => ['-e', e.name]), imageReference(identifier, version)];
  }
  return checked(type, { ...base, kind: 'local', command, args: [...head.map((value) => ({ value })), ...tail], env });
}
