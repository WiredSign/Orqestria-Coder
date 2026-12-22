/**
 * Checking that a published app really works (design D18, spec §3.8). A publish counts as
 * successful only after a real look at the app's answer, because a bare HTTP 200 proves little: a
 * protected Vercel deployment answers its visitors with Vercel's login page and `vercel deploy
 * --verify` reports 200 for it (spikes doc §15.3).
 *
 * `verifyApp` makes one GET and judges the answer:
 *
 * - `status_ok`: the answer is 2xx (a health path answering 204 is fine);
 * - `text_found`: the body holds the expected text, when one is configured;
 * - `version_matches`: the answer carries the version that was just shipped, as a response header
 *   or as an attribute in the served HTML, when a marker is configured;
 * - `not_error_page`: the body is not a platform's known error page, and with no health path it is
 *   not empty either;
 * - `health_path_missing`: a warning (`ok: true`) when no health path is configured, so the root
 *   was checked instead.
 *
 * Nothing here throws for what an unreachable or misbehaving app does: a timeout, a refused
 * connection or a redirect to another site is a failed check. The one throw is a programmer error,
 * a version marker that cannot work.
 *
 * Two safety rules for the request. Redirects are followed by hand, at most three, and only to the
 * same origin (or the https upgrade of the same host), so the headers a caller sends, which may hold
 * a protection-bypass secret, never go to another host; a redirect elsewhere is reported as
 * `redirected_elsewhere` with the host. And those headers appear in no check, no param and no log.
 */
import type { VerificationResult } from './adapters/contract.ts';
import type { ProviderKind } from './types.ts';

/** The most of a body that is read. A larger body counts as non-empty; the rest is not read. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** How many redirects are followed. */
export const MAX_REDIRECTS = 3;
export const DEFAULT_TIMEOUT_MS = 10_000;

export interface ErrorPageSignature {
  /** Reported as `signature` in the `not_error_page` check. */
  id: string;
  pattern: RegExp;
}

/**
 * What a platform's error page looks like in the body. `generic` applies to every app; a provider's
 * list applies when the caller names that provider, and when it names none every list applies. A
 * signature must be a marker no working app prints. Only what was observed goes in: Vercel's login
 * title is from spike S1 (spikes doc §15.3), `DEPLOYMENT_NOT_FOUND` is Vercel's error code.
 */
export const ERROR_PAGE_SIGNATURES: Record<ProviderKind | 'generic', readonly ErrorPageSignature[]> = {
  generic: [
    { id: 'DEPLOYMENT_NOT_FOUND', pattern: /\bDEPLOYMENT_NOT_FOUND\b/ },
  ],
  vercel: [
    // A protected deployment: Vercel's login page, HTTP 200. The en dash is Vercel's; accept a hyphen too.
    { id: 'vercel_login_page', pattern: /<title>\s*Login\s*[–—-]\s*Vercel\s*<\/title>/i },
  ],
  do_app: [],
  ssh_docker: [],
  sftp: [],
};

/** Where the version that was just shipped shows in the answer: exactly one of `header` and `bodyAttribute`. */
export type VersionMarker =
  | { header: string; bodyAttribute?: undefined; value: string }
  | { bodyAttribute: string; header?: undefined; value: string };

export interface VerifyAppInput {
  /** The app's address. With no `healthPath` this very address is fetched. */
  url: string;
  /** An absolute path on the app's origin (`/health`), or null: then the address itself is checked and a warning added. */
  healthPath: string | null;
  expectText?: string;
  versionMarker?: VersionMarker;
  /** Selects the provider's error-page signatures; without it every provider's apply. */
  provider?: ProviderKind;
  fetch?: typeof fetch;
  /** Sent on every request as given (for example a protection-bypass header). Never reported. */
  headers?: Record<string, string>;
  /** For the whole check, redirects and body included. Default 10 s. */
  timeoutMs?: number;
}

type Check = VerificationResult['checks'][number];
type Params = NonNullable<Check['params']>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/;
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
/** The longest `found` value a failed version check reports. */
const FOUND_LIMIT = 100;

interface Body { text: string; truncated: boolean }
type Answer =
  | { kind: 'response'; status: number; headers: Headers; body: Body }
  | { kind: 'elsewhere'; host: string }
  | { kind: 'too_many_redirects'; status: number }
  | { kind: 'failed'; reason: 'timeout' | 'network'; errorCode?: string };

export async function verifyApp(input: VerifyAppInput): Promise<VerificationResult> {
  const marker = input.versionMarker;
  if (marker) assertMarker(marker);

  const checks: Check[] = [];
  const target = targetUrl(input.url, input.healthPath);
  if (!target) {
    checks.push({ code: 'status_ok', ok: false, params: { reason: 'invalid_url' } });
  } else {
    const answer = await ask(target, input);
    checks.push(...judge(answer, input));
  }
  if (input.healthPath === null) checks.push({ code: 'health_path_missing', ok: true });
  return { ok: checks.every((c) => c.ok), checks };
}

/** The checks one answer earns. */
function judge(answer: Answer, input: VerifyAppInput): Check[] {
  switch (answer.kind) {
    case 'failed': {
      const params: Params = { reason: answer.reason };
      if (answer.errorCode) params.errorCode = answer.errorCode;
      return [{ code: 'status_ok', ok: false, params }];
    }
    case 'elsewhere':
      return [{ code: 'redirected_elsewhere', ok: false, params: { host: answer.host } }];
    case 'too_many_redirects':
      return [{ code: 'status_ok', ok: false, params: { status: answer.status, reason: 'too_many_redirects' } }];
    case 'response':
      break;
  }

  const { status, headers, body } = answer;
  const checks: Check[] = [{ code: 'status_ok', ok: status >= 200 && status < 300, params: { status } }];
  // A failed look inside a truncated body may only mean the part that was not read.
  const unread: Params = body.truncated ? { limitBytes: MAX_BODY_BYTES } : {};

  if (input.expectText) {
    const ok = body.text.includes(input.expectText);
    checks.push(ok || !body.truncated ? { code: 'text_found', ok } : { code: 'text_found', ok, params: unread });
  }

  const marker = input.versionMarker;
  if (marker) {
    const found = marker.header !== undefined ? headers.get(marker.header) : attributeValue(body.text, marker.bodyAttribute);
    const ok = found === marker.value;
    const params: Params = { source: marker.header !== undefined ? 'header' : 'body', name: marker.header ?? marker.bodyAttribute, expected: marker.value };
    if (!ok) {
      if (found != null) params.found = found.slice(0, FOUND_LIMIT);
      Object.assign(params, unread);
    }
    checks.push({ code: 'version_matches', ok, params });
  }

  checks.push(notErrorPage(body, input));
  return checks;
}

function notErrorPage(body: Body, input: VerifyAppInput): Check {
  const lists = input.provider ? [ERROR_PAGE_SIGNATURES.generic, ERROR_PAGE_SIGNATURES[input.provider]] : Object.values(ERROR_PAGE_SIGNATURES);
  for (const signature of lists.flat()) {
    if (signature.pattern.test(body.text)) return { code: 'not_error_page', ok: false, params: { reason: 'error_page', signature: signature.id } };
  }
  // With a health path an empty body is a fair answer (a 204); the root of an app must show something.
  if (input.healthPath === null && !body.truncated && body.text.trim() === '') {
    return { code: 'not_error_page', ok: false, params: { reason: 'empty_body' } };
  }
  return { code: 'not_error_page', ok: true };
}

/**
 * One GET, with the redirects followed by hand. All of it, the body read included, shares one
 * deadline; running out of it is `timeout`, any other failure of the request is `network`.
 */
async function ask(start: URL, input: VerifyAppInput): Promise<Answer> {
  const fetchFn = input.fetch ?? fetch;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let url = start;
    for (let followed = 0; ; followed++) {
      const response = await fetchFn(url.href, { method: 'GET', redirect: 'manual', headers: { ...input.headers }, signal: timeout.signal });
      const next = REDIRECT_STATUSES.has(response.status) ? redirectTarget(response, url) : null;
      if (!next) return { kind: 'response', status: response.status, headers: response.headers, body: await readBounded(response) };
      await response.body?.cancel().catch(() => {});
      if (!staysOnSite(url, next)) return { kind: 'elsewhere', host: next.host || next.protocol };
      if (followed >= MAX_REDIRECTS) return { kind: 'too_many_redirects', status: response.status };
      url = next;
    }
  } catch (error) {
    if (timeout.signal.aborted) return { kind: 'failed', reason: 'timeout' };
    const code = errorCodeOf(error);
    return { kind: 'failed', reason: 'network', ...(code ? { errorCode: code } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/** The address a redirect points to, or null when there is none to follow. */
function redirectTarget(response: Response, from: URL): URL | null {
  const location = response.headers.get('location');
  if (!location) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

/** The same origin, or the https upgrade of the same host. Nothing else gets the caller's headers. */
function staysOnSite(from: URL, to: URL): boolean {
  if (to.origin === from.origin) return true;
  return from.protocol === 'http:' && to.protocol === 'https:' && to.hostname === from.hostname;
}

/** Reads the body up to MAX_BODY_BYTES; a longer one is cut off there and the connection let go. */
async function readBounded(response: Response): Promise<Body> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks);
  const truncated = bytes.length > MAX_BODY_BYTES;
  return { text: bytes.subarray(0, MAX_BODY_BYTES).toString('utf8'), truncated };
}

/** The first value of the HTML attribute `name`, quoted either way or bare; undefined when there is none. */
function attributeValue(html: string, name: string): string | undefined {
  const escaped = name.replace(/[.\\^$*+?()[\]{}|-]/g, '\\$&');
  const match = new RegExp(`(?<![A-Za-z0-9_:.-])${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`).exec(html);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/** The address to fetch, or null when the input cannot be one: not http(s), or a path that leaves the origin. */
function targetUrl(address: string, healthPath: string | null): URL | null {
  let base: URL;
  try {
    base = new URL(address);
  } catch {
    return null;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null;
  if (healthPath === null) return base;
  // `//host/x`, `https://host/x` and `\host` would each point somewhere else once resolved against the origin.
  if (!healthPath.startsWith('/') || healthPath.startsWith('//') || healthPath.includes('\\')) return null;
  const target = new URL(healthPath, base.origin);
  return target.origin === base.origin ? target : null;
}

function errorCodeOf(error: unknown): string | undefined {
  const holder = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = holder?.cause?.code ?? holder?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined;
}

function assertMarker(marker: VersionMarker): void {
  const { header, bodyAttribute, value } = marker;
  if ((header === undefined) === (bodyAttribute === undefined)) {
    throw new Error('A version marker names exactly one of header and bodyAttribute'); // i18n-ignore: a caller bug
  }
  if (typeof value !== 'string' || value === '') throw new Error('A version marker needs a non-empty value'); // i18n-ignore: a caller bug
  if (header !== undefined && !HEADER_NAME.test(header)) throw new Error(`Not a header name: ${JSON.stringify(header)}`); // i18n-ignore: a caller bug
  if (bodyAttribute !== undefined && !ATTRIBUTE_NAME.test(bodyAttribute)) {
    throw new Error(`Not an attribute name: ${JSON.stringify(bodyAttribute)}`); // i18n-ignore: a caller bug
  }
}
