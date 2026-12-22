/** Public-web previews are data. No browser session, credentials, JavaScript or model is used. */
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { extname } from 'node:path';
import { m } from '@orqestria/i18n';
import { classify, safeName } from '../attachments.ts';
import { DomainError } from '../errors.ts';

export interface PreviewAddress { address: string; family: 4 | 6 }
export interface PreviewResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  destroy?: () => void;
}
export interface PreviewRequest {
  url: URL;
  /** Every DNS answer was checked; the transport must connect to this address without resolving again. */
  address: PreviewAddress;
  signal: AbortSignal;
}
export interface PreviewDependencies {
  resolve: (hostname: string) => Promise<PreviewAddress[]>;
  request: (request: PreviewRequest) => Promise<PreviewResponse>;
}
export interface ReferencePreview {
  sourceUrl: string;
  /** The source answered, or refused automated clients while its own site served the image; an unavailable image does not invalidate this page. */
  sourceVerified: boolean;
  title?: string;
  image?: { bytes: Buffer; name: string; mime: string };
  previewStatus: 'available' | 'unavailable';
  unavailableReason?: 'blocked' | 'unreachable' | 'too_large' | 'unsupported';
}
export interface PreviewOptions {
  signal?: AbortSignal;
  /** Search results must be concrete visual examples, never collection-page social covers. */
  designSearch?: boolean;
  /** Optional search-provider image hint. It goes through the same network and byte checks. */
  imageUrl?: string;
  deps?: Partial<PreviewDependencies>;
  timeoutMs?: number;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 10_000;
const SOCIAL_IMAGE = /(?:^|[/_.-])(?:logo|avatar|_og|og-image|opengraph|social(?:-card|-preview)?)(?:[._/?-]|$)/i; // keyword-ok: image file paths, machine text
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Bot challenges and access refusals: the page is likely real, it only declines this client. 404 and 5xx are not refusals. */
const REFUSALS = new Set([202, 401, 403, 429]);
type UnavailableReason = NonNullable<ReferencePreview['unavailableReason']>;
class PreviewFailure extends Error {
  readonly reason: UnavailableReason;
  readonly refused: boolean;
  constructor(reason: UnavailableReason, refused = false) { super(); this.reason = reason; this.refused = refused; }
}

/** Lexical validation only. DNS is checked immediately before every network connection too. */
export function validatePublicHttpsUrl(value: string): URL {
  const invalid = () => new DomainError('validation_error', m.srv_moodboard_preview_url_invalid());
  let url: URL;
  try {
    if (value.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(value)) throw invalid();
    url = new URL(value);
  } catch { throw invalid(); }
  const host = hostname(url);
  if (url.protocol !== 'https:' || url.username || url.password || !host || (url.port && url.port !== '443')) throw invalid();
  if (isIP(host)) {
    if (!publicAddress(host)) throw invalid();
  } else if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|test|invalid)$/.test(host.replace(/\.$/, ''))) {
    throw invalid();
  }
  url.hash = '';
  return url;
}

/** Returns an honest link-only result on failure; caller cancellation is not converted to success. */
export async function previewReference(sourceUrl: string, options: PreviewOptions = {}): Promise<ReferencePreview> {
  options.signal?.throwIfAborted();
  const source = validatePublicHttpsUrl(sourceUrl);
  const result: ReferencePreview = { sourceUrl: source.href, sourceVerified: false, previewStatus: 'unavailable' };
  if (options.designSearch && isDesignCollectionUrl(source.href)) return { ...result, unavailableReason: 'unsupported' };
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.max(1, Math.min(options.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const deps: PreviewDependencies = { resolve: resolveAddresses, request: requestPinned, ...options.deps };
  try {
    let page: Awaited<ReturnType<typeof download>>;
    try { page = await download(source, deps, signal, false, options.designSearch ? 'design' : undefined); }
    catch (error) {
      // A refused page may still be represented by an image its own site serves; another site's image proves nothing.
      if (!(error instanceof PreviewFailure && error.refused && options.imageUrl)) throw error;
      let target: URL;
      try { target = validatePublicHttpsUrl(new URL(options.imageUrl).href); } catch { throw error; }
      if (isIP(hostname(source)) || siteOf(target) !== siteOf(source)) throw error;
      if (options.designSearch && SOCIAL_IMAGE.test(target.pathname)) throw error;
      const preview = await download(target, deps, signal, true);
      const image = imageFile(preview.url, preview.bytes);
      if (!image || siteOf(preview.url) !== siteOf(source)) throw error;
      return { ...result, sourceVerified: true, previewStatus: 'available', image };
    }
    result.sourceUrl = page.url.href;
    result.sourceVerified = true;
    const direct = imageFile(page.url, page.bytes);
    if (direct) return { ...result, previewStatus: 'available', image: direct };
    if (!isHtml(page.mime)) throw new PreviewFailure('unsupported');
    const metadata = pageMetadata(page.bytes.toString('utf8'), page.url);
    if (metadata.title) result.title = metadata.title;
    const allowSocialImage = !options.designSearch || (isDesignDetailUrl(page.url) && hostname(page.url).replace(/^www\./, '') !== 'nicelydone.club');
    const hints = [...metadata.screens, options.imageUrl, ...(allowSocialImage ? [metadata.image] : [])]
      .filter((url): url is string => !!url);
    let lastFailure: unknown = new PreviewFailure('unsupported');
    for (const imageUrl of [...new Set(hints)].slice(0, 3)) {
      signal.throwIfAborted();
      try {
        let target: URL;
        try { target = validatePublicHttpsUrl(new URL(imageUrl, page.url).href); } catch { throw new PreviewFailure('blocked'); }
        if (options.designSearch && SOCIAL_IMAGE.test(target.pathname)) throw new PreviewFailure('unsupported');
        const preview = await download(target, deps, signal, true);
        const image = imageFile(preview.url, preview.bytes);
        if (!image) throw new PreviewFailure('unsupported');
        return { ...result, previewStatus: 'available', image };
      } catch (error) { options.signal?.throwIfAborted(); lastFailure = error; }
    }
    throw lastFailure;
  } catch (error) {
    options.signal?.throwIfAborted();
    return { ...result, unavailableReason: error instanceof PreviewFailure ? error.reason : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/** One supported public library page may supply concrete screen links; never a recursive crawl. */
export async function discoverDesignExamples(sourceUrl: string, options: Pick<PreviewOptions, 'signal' | 'deps' | 'timeoutMs'> & { limit?: number } = {}): Promise<string[]> {
  options.signal?.throwIfAborted();
  const source = validatePublicHttpsUrl(sourceUrl);
  if (!isDesignDiscoveryUrl(source.href)) return [];
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.max(1, Math.min(options.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  const deps: PreviewDependencies = { resolve: resolveAddresses, request: requestPinned, ...options.deps };
  try {
    const page = await download(source, deps, signal, false, 'discovery');
    if (!isHtml(page.mime)) return [];
    return pageMetadata(page.bytes.toString('utf8'), page.url).examples.slice(0, Math.min(Math.max(options.limit ?? 16, 1), 16));
  } catch { options.signal?.throwIfAborted(); return []; }
  finally { clearTimeout(timer); }
}

const NICELYDONE_SCREEN = /^\/examples\/screens\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/?$/i;
export function isDesignDiscoveryUrl(value: string): boolean {
  const url = new URL(value);
  return hostname(url).replace(/^www\./, '') === 'nicelydone.club'
    && /^\/(?:examples\/(?:tags|apps|screens)|apps)\/[^/]+\/?$/i.test(url.pathname)
    && !NICELYDONE_SCREEN.test(url.pathname);
}

/** Known discovery pages are useful to search, but are not themselves a visual reference. */
export function isDesignCollectionUrl(value: string): boolean {
  const url = new URL(value), host = hostname(url).replace(/^www\./, ''), path = url.pathname;
  if (host === 'dribbble.com') return !/^\/shots\/\d+(?:[-/]|$)/i.test(path);
  if (host === 'nicelydone.club') return !NICELYDONE_SCREEN.test(path);
  if (host === 'behance.net') return !/^\/gallery\/\d+(?:\/|$)/i.test(path);
  if (host === 'awwwards.com') return !/^\/sites\/[^/]+\/?$/i.test(path);
  return path === '/' || /^\/(?:search|tags?|categories|category|collections?)(?:\/|$)/i.test(path);
}

function isDesignDetailUrl(url: URL): boolean {
  return ['dribbble.com', 'nicelydone.club', 'behance.net', 'awwwards.com'].includes(hostname(url).replace(/^www\./, ''))
    && !isDesignCollectionUrl(url.href);
}

/** Registrable-site approximation: the last two labels, three under a short second-level label (example.co.uk). */
function siteOf(url: URL): string {
  const labels = hostname(url).replace(/\.$/, '').split('.');
  const take = labels.length > 2 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2;
  return labels.slice(-take).join('.');
}

function hostname(url: URL): string { return url.hostname.replace(/^\[|\]$/g, '').toLowerCase(); }

/** Conservative public-unicast allowlist. Transition, documentation and special-use ranges stay out. */
function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224
      && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168))
      && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      && !(a === 203 && b === 0 && c === 113);
  }
  if (family !== 6 || address.includes('.')) return false;
  const [left = '', right = ''] = address.toLowerCase().split('::');
  const start = left ? left.split(':') : [];
  const end = right ? right.split(':') : [];
  const parts = address.includes('::') ? [...start, ...Array(8 - start.length - end.length).fill('0'), ...end] : start;
  const a = Number.parseInt(parts[0] ?? '0', 16);
  const b = Number.parseInt(parts[1] ?? '0', 16);
  return a >= 0x2000 && a <= 0x3fff
    && !(a === 0x2001 && (b <= 0x1ff || b === 0xdb8))
    && a !== 0x2002
    && !(a === 0x3fff && b <= 0x0fff);
}

async function resolveAddresses(host: string): Promise<PreviewAddress[]> {
  return (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) => ({ address, family: family as 4 | 6 }));
}

/** Rejects an address outside the public web, after DNS too: a public name may answer with a private address. */
export async function assertPublicUrl(value: string): Promise<void> {
  const host = hostname(validatePublicHttpsUrl(value));
  const addresses = isIP(host) ? [host] : (await resolveAddresses(host)).map(({ address }) => address);
  if (!addresses.length || !addresses.every(publicAddress)) throw new PreviewFailure('blocked');
}

/** A fresh TLS socket with fixed lookup preserves certificate/Host checks for the original name. */
function requestPinned({ url, address, signal }: PreviewRequest): Promise<PreviewResponse> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: 'GET', agent: false, signal, maxHeaderSize: 16 * 1024,
      headers: { Accept: 'text/html,image/png,image/jpeg,image/webp,image/gif;q=0.9', 'Accept-Encoding': 'identity', 'User-Agent': 'Orqestria-Design-Preview/1.0' },
      family: address.family,
      lookup: (_hostname, options, callback) => {
        // Node may request all answers for connection-family selection. Still return only our pin.
        if (typeof options === 'object' && options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
    }, (response) => {
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response, destroy: () => { response.destroy(); } });
    });
    request.once('error', reject);
    request.end();
  });
}

async function download(initial: URL, deps: PreviewDependencies, signal: AbortSignal, imageOnly: boolean, mode?: 'design' | 'discovery'): Promise<{ url: URL; bytes: Buffer; mime: string }> {
  let url = initial;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    signal.throwIfAborted();
    try { url = validatePublicHttpsUrl(url.href); } catch { throw new PreviewFailure('blocked'); }
    if ((mode === 'design' && isDesignCollectionUrl(url.href)) || (mode === 'discovery' && !isDesignDiscoveryUrl(url.href))) throw new PreviewFailure('unsupported');
    const host = hostname(url);
    const literalFamily = isIP(host);
    const addresses = literalFamily ? [{ address: host, family: literalFamily as 4 | 6 }]
      : await abortable(deps.resolve(host), signal);
    if (!addresses.length || addresses.some((entry) => isIP(entry.address) !== entry.family || !publicAddress(entry.address))) throw new PreviewFailure('blocked');
    const response = await abortable(deps.request({ url, address: addresses[0]!, signal }), signal);
    try {
      if (REDIRECTS.has(response.status)) {
        const location = header(response, 'location');
        if (!location || redirects === MAX_REDIRECTS) throw new PreviewFailure('unreachable');
        try { url = validatePublicHttpsUrl(new URL(location, url).href); } catch { throw new PreviewFailure('blocked'); }
        continue;
      }
      if (response.status !== 200) throw new PreviewFailure('unreachable', REFUSALS.has(response.status));
      const encoding = header(response, 'content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity') throw new PreviewFailure('unsupported');
      const mime = header(response, 'content-type').split(';')[0]!.trim().toLowerCase();
      const limit = !imageOnly && isHtml(mime) ? MAX_HTML_BYTES : MAX_IMAGE_BYTES;
      const declaredLength = Number(header(response, 'content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > limit) throw new PreviewFailure('too_large');
      const chunks: Buffer[] = [];
      let length = 0;
      const iterator = response.body[Symbol.asyncIterator]();
      while (true) {
        const chunk = await abortable(iterator.next(), signal);
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > limit) throw new PreviewFailure('too_large');
        chunks.push(Buffer.from(chunk.value));
      }
      return { url, mime, bytes: Buffer.concat(chunks, length) };
    } finally { response.destroy?.(); }
  }
  throw new PreviewFailure('unreachable');
}

function header(response: PreviewResponse, key: string): string {
  const value = response.headers[key] ?? Object.entries(response.headers).find(([name]) => name.toLowerCase() === key)?.[1];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}
function isHtml(mime: string): boolean { return mime === 'text/html' || mime === 'application/xhtml+xml'; }

function imageFile(url: URL, bytes: Buffer): ReferencePreview['image'] {
  // Reuse AttachmentStore's byte-based classifier. Claimed HTTP MIME never makes HTML/SVG an image.
  const detected = classify('preview', '', bytes);
  if (detected.kind !== 'image') return undefined;
  const extension = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' } as Record<string, string>)[detected.mime]!;
  let name: string;
  try { name = safeName(decodeURIComponent(url.pathname.split('/').pop() || 'preview')); } catch { name = 'preview'; }
  const stem = name.slice(0, name.length - extname(name).length).slice(0, 160) || 'preview';
  return { bytes, name: `${stem}${extension}`, mime: detected.mime };
}

function pageMetadata(html: string, url: URL): { title?: string; image?: string; screens: string[]; examples: string[] } {
  const meta = new Map<string, string>();
  const screens: string[] = [];
  const examples = new Set<string>();
  const detail = isDesignDetailUrl(url);
  const nicelydoneScreen = hostname(url).replace(/^www\./, '') === 'nicelydone.club'
    ? /^\/examples\/screens\/([a-f0-9-]{36})\/?$/i.exec(url.pathname)?.[1] : undefined;
  const lower = html.toLowerCase();
  let fallbackTitle = '';
  let offset = 0;
  // Scan once, including malformed markup. A repeated unterminated tag must not cause regex backtracking.
  while (offset < html.length) {
    const start = html.indexOf('<', offset);
    if (start < 0) break;
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      if (end < 0) break;
      offset = end + 3;
      continue;
    }
    let end = start + 1;
    let quote = '';
    for (; end < html.length; end++) {
      const char = html[end]!;
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
    }
    if (end === html.length) break;
    offset = end + 1;
    const name = /^<([a-z][a-z0-9]*)\b/.exec(lower.slice(start, Math.min(end + 1, start + 32)))?.[1];
    if (name === 'script' || name === 'style' || name === 'title' || name === 'textarea') {
      const close = lower.indexOf(`</${name}`, offset);
      if (close < 0) break;
      if (name === 'title' && !fallbackTitle) fallbackTitle = decodeEntities(html.slice(offset, Math.min(close, offset + 2000)));
      offset = close;
      continue;
    }
    if ((name !== 'meta' && name !== 'a' && !(detail && name === 'img')) || end - start > 16 * 1024) continue;
    const attrs = new Map<string, string>();
    for (const attr of html.slice(start, end + 1).matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs.set(attr[1]!.toLowerCase(), decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ''));
    }
    if (name === 'a') {
      if (examples.size < 16 && attrs.has('href')) {
        try {
          const target = validatePublicHttpsUrl(new URL(attrs.get('href')!, url).href);
          if (hostname(target).replace(/^www\./, '') === 'nicelydone.club' && NICELYDONE_SCREEN.test(target.pathname)) {
            target.search = ''; examples.add(target.href);
          }
        } catch { /* Unsupported links are not design examples. */ }
      }
      continue;
    }
    if (name === 'img') {
      const image = attrs.get('data-src') ?? attrs.get('src');
      const label = `${attrs.get('class') ?? ''} ${attrs.get('alt') ?? ''} ${image ?? ''}`;
      if (image && screens.length < 2 && !/avatar|logo|thumbnail/i.test(label)
        && (nicelydoneScreen ? image.includes(`/f/${nicelydoneScreen}.`) : /shot-media|shot-image|screenshot|\/userupload\//i.test(label))) screens.push(image);
      continue;
    }
    const key = (attrs.get('property') ?? attrs.get('name'))?.toLowerCase();
    if (key && !meta.has(key) && attrs.get('content')) meta.set(key, attrs.get('content')!);
  }
  const rawTitle = meta.get('og:title') ?? meta.get('twitter:title') ?? fallbackTitle;
  const title = rawTitle.replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const image = (meta.get('og:image:secure_url') ?? meta.get('og:image') ?? meta.get('twitter:image') ?? meta.get('twitter:image:src'))?.trim();
  return { ...(title ? { title } : {}), ...(image ? { image } : {}), screens, examples: [...examples] };
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|quot|apos|lt|gt|nbsp);/gi, (entity, code: string) => {
    if (code.startsWith('#')) {
      const point = Number.parseInt(code.slice(/^#x/i.test(code) ? 2 : 1), /^#x/i.test(code) ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '';
    }
    return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' } as Record<string, string>)[code.toLowerCase()] ?? entity;
  });
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
