import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { DomainError } from '../src/errors.ts';
import { createHttpServer } from '../src/http.ts';
import { currentLocale, withRequestLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

describe('request locale', () => {
  it('renders messages in English outside a request', () => {
    expect(currentLocale()).toBe('en');
    expect(m.common_cancel()).toBe('Cancel');
    expect(new DomainError('not_found', m.srv_core_no_such_route()).message).toBe('No such route');
  });

  it('renders messages in the request language, also after an await', async () => {
    await withRequestLocale('de-DE,de;q=0.9', async () => {
      expect(m.common_cancel()).toBe('Abbrechen');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(m.common_cancel()).toBe('Abbrechen');
    });
    expect(m.common_cancel()).toBe('Cancel');
  });

  it('keeps overlapping requests apart', async () => {
    const seen: string[] = [];
    const run = (lang: string, delay: number) => withRequestLocale(lang, async () => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      seen.push(m.common_cancel());
    });
    await Promise.all([run('hu', 10), run('de', 1), run('fr', 5)]);
    expect(seen.sort()).toEqual(['Abbrechen', 'Cancel', 'Mégse']);
  });
});

describe('HTTP errors', () => {
  let dir: string;
  let rt: Runtime;
  let server: Server;
  let base: string;
  let token: string;

  beforeEach(async () => {
    dir = scratchDir();
    rt = makeRuntime(dir);
    token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rt.close();
    cleanup(dir);
  });

  const notFound = async (headers: Record<string, string>) =>
    ((await (await fetch(`${base}/api/no-such-route`, { headers: { Authorization: `Bearer ${token}`, ...headers } })).json()) as { error: { code: string; message: string } }).error;

  it('answers in the Accept-Language of the request', async () => {
    expect(await notFound({ 'Accept-Language': 'hu-HU,hu;q=0.9' })).toEqual({ code: 'not_found', message: 'Nincs ilyen útvonal', details: { reason: 'route_not_found' } });
    expect((await notFound({ 'Accept-Language': 'de' })).message).toBe('Diese Route gibt es nicht');
  });

  it('answers in English without the header or for another language', async () => {
    expect((await notFound({})).message).toBe('No such route');
    expect((await notFound({ 'Accept-Language': 'fr-FR' })).message).toBe('No such route');
  });
});

describe('background work', () => {
  it('runs in English even when a request in another language queued it', async () => {
    const { withBaseLocale } = await import('../src/locale.ts');
    const seen = await withRequestLocale('hu', () => new Promise<string>((resolve) => queueMicrotask(() => withBaseLocale(() => resolve(m.common_cancel())))));
    expect(seen).toBe('Cancel');
  });
});
