/** Authenticated, bounded reads of aggregate application measurements. No deployment side effects. */
import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { validatePublicHttpsUrl, type PreviewAddress, type PreviewResponse } from '../moodboard/preview.ts';
import type { CollectionResult, MetricReading } from './types.ts';

declare const __ORQESTRIA_BUNDLED__: boolean | undefined;

export const APPLICATION_MARKER = 'orqestria-application-metrics v1';
export const APPLICATION_MAX_BYTES = 32 * 1024;
const TIMEOUT_MS = 10_000;
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER);
const schema = z.object({
  schema: z.literal(1), measuredAt: z.iso.datetime(), windowMs: z.number().finite().min(1).max(60_000),
  release: z.string().max(200).optional(),
  http: z.object({ count, errors: count, durationMs: duration }).strict().optional(),
  db: z.object({ count, durationMs: duration, slow: count }).strict().optional(),
  process: z.object({ cpuPercent: duration.optional(), memoryBytes: count.optional() }).strict().optional(),
}).strict();

export function validateApplicationEndpoint(value: string): URL {
  try {
    const url = validatePublicHttpsUrl(value);
    if (url.search || value.includes('#')) throw new Error();
    return url;
  } catch { throw new DomainError('validation_error', m.status_app_endpoint_invalid(), { reason: 'invalid_response' }); }
}

export function validateApplicationToken(value: string): void {
  if (!/^[A-Za-z0-9_-]{32,512}$/.test(value)) throw new DomainError('validation_error', m.status_app_token_invalid(), { reason: 'credentials' });
}

function invalid(): DomainError { return new DomainError('validation_error', m.status_app_response_invalid(), { reason: 'invalid_response' }); }

export function parseApplicationSnapshot(input: unknown, nowMs = Date.now(), expectedRelease?: string): CollectionResult {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw invalid();
  const data = parsed.data, measured = Date.parse(data.measuredAt);
  if (expectedRelease !== undefined && data.release !== expectedRelease) throw invalid();
  // A cached response or remote clock error must never become a fresh healthy measurement.
  if (measured > nowMs + 5000 || measured < nowMs - 120_000) throw invalid();
  if ((!data.http && !data.db && (!data.process || Object.keys(data.process).length === 0))
    || (data.http && (data.http.errors > data.http.count || (!data.http.count && data.http.durationMs !== 0)))
    || (data.db && (data.db.slow > data.db.count || (!data.db.count && data.db.durationMs !== 0)))) throw invalid();
  const readings: MetricReading[] = [];
  const add = (key: MetricReading['key'], value: number, unit: MetricReading['unit']) => readings.push({ key, scope: 'process', value, unit });
  if (data.http) {
    add('http.requests', data.http.count * 1000 / data.windowMs, 'per_second');
    if (data.http.count) {
      add('http.duration', data.http.durationMs / data.http.count, 'ms');
      add('http.errors', data.http.errors * 100 / data.http.count, 'percent');
    }
  }
  if (data.db) {
    add('db.calls', data.db.count * 1000 / data.windowMs, 'per_second');
    if (data.db.count) add('db.duration', data.db.durationMs / data.db.count, 'ms');
    add('db.slow', data.db.slow, 'count');
  }
  if (data.process?.cpuPercent !== undefined) add('cpu.percent', data.process.cpuPercent, 'percent');
  if (data.process?.memoryBytes !== undefined) add('memory.used', data.process.memoryBytes, 'bytes');
  return { state: 'ready', readings, measuredAt: data.measuredAt };
}

export interface ApplicationDependencies {
  resolve(hostname: string): Promise<PreviewAddress[]>;
  request(input: { url: URL; address: PreviewAddress; token: string; signal: AbortSignal }): Promise<PreviewResponse>;
  now(): number;
}

/** Optional dependency seam is for offline protocol/transport tests; runtime uses pinned HTTPS. */
export async function collectApplication(endpoint: string, token: string, callerSignal: AbortSignal, overrides: Partial<ApplicationDependencies> = {}, expectedRelease?: string): Promise<CollectionResult> {
  callerSignal.throwIfAborted();
  const url = validateApplicationEndpoint(endpoint);
  validateApplicationToken(token);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  timer.unref();
  const signal = AbortSignal.any([callerSignal, controller.signal]);
  const deps: ApplicationDependencies = { resolve: resolveAddresses, request: requestPinned, now: Date.now, ...overrides };
  try {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(host);
    const addresses = family ? [{ address: host, family: family as 4 | 6 }] : await abortable(deps.resolve(host), signal);
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry))) throw invalid();
    const response = await abortable(deps.request({ url, address: addresses[0]!, token, signal }), signal);
    try {
      if (response.status === 401 || response.status === 403) return { state: 'denied', reason: 'credentials', readings: [] };
      if (response.status !== 200) throw invalid(); // Never follow a redirect carrying credentials.
      const header = (name: string): string => {
        const value = response.headers[name];
        return Array.isArray(value) ? value[0] ?? '' : value ?? '';
      };
      if (header('content-type').split(';')[0]?.trim().toLowerCase() !== 'application/json'
        || (header('content-encoding') && header('content-encoding').toLowerCase() !== 'identity')
        || Number(header('content-length')) > APPLICATION_MAX_BYTES) throw invalid();
      let length = 0;
      const chunks: Buffer[] = [], iterator = response.body[Symbol.asyncIterator]();
      while (true) {
        const next = await abortable(iterator.next(), signal);
        if (next.done) break;
        length += next.value.byteLength;
        if (length > APPLICATION_MAX_BYTES) throw invalid();
        chunks.push(Buffer.from(next.value));
      }
      let data: unknown;
      try { data = JSON.parse(Buffer.concat(chunks, length).toString('utf8')); } catch { throw invalid(); }
      return parseApplicationSnapshot(data, deps.now(), expectedRelease);
    } finally { response.destroy?.(); }
  } catch (error) {
    callerSignal.throwIfAborted();
    if (error instanceof DomainError) throw error;
    throw new DomainError('internal_error', m.status_app_connection_failed(), { reason: 'connection' });
  } finally { clearTimeout(timer); }
}

function isPublicAddress(entry: PreviewAddress): boolean {
  if (isIP(entry.address) !== entry.family) return false;
  try { validatePublicHttpsUrl(`https://${entry.family === 6 ? `[${entry.address}]` : entry.address}/`); return true; }
  catch { return false; }
}

async function resolveAddresses(host: string): Promise<PreviewAddress[]> {
  return (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) => ({ address, family: family as 4 | 6 }));
}

function requestPinned({ url, address, token, signal }: Parameters<ApplicationDependencies['request']>[0]): Promise<PreviewResponse> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: 'GET', agent: false, signal, maxHeaderSize: 16 * 1024, family: address.family,
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache' },
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
    }, (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response, destroy: () => { response.destroy(); } }));
    request.once('error', reject);
    request.end();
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

export async function applicationTemplate(): Promise<string> {
  return readFile(new URL(typeof __ORQESTRIA_BUNDLED__ !== 'undefined' && __ORQESTRIA_BUNDLED__ ? './orqestria-metrics.mjs' : './assets/orqestria-metrics.mjs', import.meta.url), 'utf8');
}

/** Model input: deliberately English, with no token or target credentials interpolated. */
export const APPLICATION_TASK = [
  'Add Orqestria application measurements to this project using its actual server stack. Inspect the stack before choosing integration points.',
  `Mark the main module with a comment containing exactly: ${APPLICATION_MARKER}. A marker is source presence only, never proof of a running endpoint.`,
  'For a persistent Node.js server, use the supplied dependency-free module. Keep one instance per process. Mount its handler before HTTP timing middleware, redirects and authentication redirects. Use the existing ORM/driver hooks or measureDatabase around actual DB operations, not an invented DB probe.',
  'Expose GET /_orqestria/metrics over the application’s public HTTPS origin; never forward redirects. Require a random base64url token of at least 32 characters from ORQESTRIA_METRICS_TOKEN. For supported managed persistent Node deployments on SSH or DigitalOcean, use get_application_monitoring for the actual reference, commit and test the source integration through normal work, then call prepare_application_monitoring before plan_publish_operation. The runtime creates and delivers target-bound authentication without revealing the token. Never read or request that token, patch an already frozen artifact, or bypass existing publishing approval. Manual provider secret and Orqestria connection settings are for an existing non-managed endpoint. Never write tokens into code, tasks, logs, URLs, screenshots or Git; never turn off endpoint authentication. Missing optional measurements do not prohibit an otherwise valid publish or rollback.',
  'Protocol: strict JSON {schema:1, measuredAt: ISO UTC timestamp, windowMs: 1..60000, http?:{count,errors,durationMs}, db?:{count,durationMs,slow}, process?:{cpuPercent?,memoryBytes?}, release?:string}. Counts are nonnegative safe integers; durations are finite nonnegative milliseconds. Errors count HTTP 5xx. Include only supported metrics and actual completed-operation durations. Do not calculate p95 from averages. Process CPU percent uses one CPU core as 100%; process RAM is RSS bytes. Do not label either as host or container usage.',
  'Keep aggregate windows in bounded memory, cache a completed snapshot for at most 60 seconds, return 503 while no valid completed window exists, and discard windows longer than a minute after sleep or pauses. Do not count the metrics endpoint itself. Use timing-safe authentication, Cache-Control no-store, no request/SQL/route labels or bodies, no per-request logs or network sends. Emit release from ORQESTRIA_RELEASE_ID first, falling back to ORQESTRIA_RELEASE; the managed deployment ID takes precedence over a legacy label.',
  'For PHP/Laravel or another stack, implement and test a stack-native equivalent of this protocol using that runtime’s existing shared counter/cache facilities. Do not paste a Node module into a non-Node application. Serverless or multiple replicas need a valid instance strategy; a random replica’s metrics are not whole-app totals. Do not silently add a cloud service or DB-admin instrumentation. Explain unsupported process metrics honestly.',
  'Static-only and SFTP publishing targets cannot host this application module. Do not introduce a backend or persistent process merely to simulate monitoring support; report application measurements as unsupported for that target.',
  'Add focused tests for authentication, aggregation, absent metrics, empty windows, counter reset and failure behavior. Observe a relevant test fail first, then pass. Include a real local HTTP test; show what is source-checked versus actually deployed. Commit the module with the app so normal source export ships it; do not deploy or change provider settings without the user’s authorization.',
].join('\n\n');
