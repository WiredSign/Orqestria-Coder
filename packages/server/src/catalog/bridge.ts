/** The website's only unauthenticated desktop surface: bounded public package presence, plus the open project's and this computer's name for the catalog card. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { invalid, SEMVER } from './bundle.ts';
import type { CatalogService } from './service.ts';
import type { AppPresence } from './presence.ts';

const statusRequest = z.object({
  packages: z.array(z.object({
    id: z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    version: z.string().max(100).regex(SEMVER),
  }).strict()).max(500),
}).strict();
export function parseCatalogStatus(input: unknown): { packages: Array<{ id: string; version: string }> } {
  const parsed = statusRequest.safeParse(input);
  if (!parsed.success) invalid();
  return parsed.data;
}
interface BridgeIo {
  readBody(req: IncomingMessage, limit: number): Promise<string>;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
  sendError(res: ServerResponse, error: unknown): void;
}
export async function serveCatalogStatusBridge(
  req: IncomingMessage, res: ServerResponse, pathname: string,
  catalog: CatalogService, presence: AppPresence, io: BridgeIo, testOrigins: readonly string[] = [],
): Promise<boolean> {
  if (pathname !== '/catalog/status') return false;
  const origin = req.headers.origin;
  const allowed = origin === 'https://orqestria.com'
    || (typeof origin === 'string' && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?$/.test(origin) && testOrigins.includes(origin));
  if (!allowed) {
    io.sendError(res, new DomainError('forbidden', m.srv_core_origin_not_allowed()));
    return true;
  }
  res.setHeader('Access-Control-Allow-Origin', origin!);
  res.setHeader('Vary', 'Origin'); // i18n-ignore: HTTP protocol header.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.method === 'OPTIONS') {
    const method = req.headers['access-control-request-method'];
    const headers = String(req.headers['access-control-request-headers'] ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
    if (method !== 'POST' || headers.some((header) => header !== 'content-type')) {
      io.sendError(res, new DomainError('forbidden', m.srv_core_origin_not_allowed()));
      return true;
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.writeHead(204).end();
    return true;
  }
  if (req.method !== 'POST') {
    io.sendError(res, new DomainError('not_found', m.srv_core_no_such_route()));
    return true;
  }
  try {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) invalid();
    if (Number(req.headers['content-length'] ?? 0) > 128 * 1024)
      throw new DomainError('payload_too_large', m.srv_core_body_too_large());
    const raw = await io.readBody(req, 128 * 1024);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { invalid(); }
    io.sendJson(res, 200, { ...catalog.status(parseCatalogStatus(body).packages), app: presence.describe() });
  } catch (error) {
    io.sendError(res, error);
  }
  return true;
}
