import { existsSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixture } from './fixtures/releaseStagingFixture.ts';
import { activateCandidate, createStagingSession, currentGeneration, readStagingFeed, stageCandidate, STAGING_FEEDS, writeStagingCaddyfile, type StagingSession } from '../../../scripts/releaseStaging.ts';


function versionOf(body: any) { return Array.isArray(body) ? body[0].version : body.version; }

describe('local-only staging activation', { timeout: 30_000 }, () => {
  it('serves all six real HTTP paths through staging, switch, lost acknowledgement, retry and rollback', async () => {
    const session = createStagingSession(); const baseline = fixture('0.5.700'); const candidate = fixture('0.5.701');
    const old = stageCandidate(session, baseline); activateCandidate(session, old, null);
    const configPath = writeStagingCaddyfile(session, 8137);
    const caddy = readFileSync(configPath, 'utf8');
    expect(caddy).toContain(JSON.stringify(join(session.root, 'feed-current')));
    const configuredPaths = caddy.split('\n').find(line => line.trim().startsWith('@feeds path '))!.trim().split(/\s+/).slice(2);
    expect(configuredPaths).toEqual(STAGING_FEEDS.map(name => `/updates/${name}`));
    const server = createServer((request, response) => {
      const body = configuredPaths.includes(request.url!) ? readStagingFeed(session, request.url!) : null;
      response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(body ?? '{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No local listener');
    const base = `http://127.0.0.1:${address.port}`;
    const observations: unknown[] = [];
    const check = async (label: string, version: string) => {
      const bodies = await Promise.all(STAGING_FEEDS.map(async name => {
        const response = await fetch(`${base}/updates/${name}`); expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
        const body = await response.json(); expect(versionOf(body)).toBe(version); expect(body).toEqual((version === '0.5.700' ? baseline : candidate).feeds[name]); return { path: `/updates/${name}`, body };
      })); observations.push({ label, bodies });
    };
    try {
      await check('baseline', '0.5.700'); const next = stageCandidate(session, candidate); await check('staged', '0.5.700');
      // Caller loses the result after the filesystem operation, then inspects and retries.
      expect(() => { activateCandidate(session, next, old); throw new Error('injected lost acknowledgement'); }).toThrow('injected lost acknowledgement'); await check('acknowledgement-lost', '0.5.701');
      expect(activateCandidate(session, next, old)).toBe('already-current'); await check('retried', '0.5.701');
      expect(() => activateCandidate(session, old, null)).toThrow('state changed');
      activateCandidate(session, old, next); await check('rolled-back', '0.5.700');
      expect((await fetch(`${base}/updates/other.json`)).status).toBe(404);
      expect(existsSync(join(session.root, 'generations', old))).toBe(true); expect(existsSync(join(session.root, 'generations', next))).toBe(true);
      writeFileSync(join(session.root, 'http-observations.json'), JSON.stringify({ transport: 'Node loopback HTTP fixture, not Caddy', configPath, observations }, null, 2));
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
  it('rejects a mixed candidate before staging', () => {
    const session = createStagingSession(); const candidate = fixture('0.5.701');
    (candidate.feeds['latest-linux.json'] as any).version = '0.5.700';
    expect(() => stageCandidate(session, candidate)).toThrow(); expect(currentGeneration(session)).toBeNull();
  });
  it.each(STAGING_FEEDS)('rejects a missing %s before writing a generation', name => {
    const session = createStagingSession(); const candidate = fixture('0.5.701'); delete (candidate.feeds as any)[name];
    expect(() => stageCandidate(session, candidate)).toThrow(); expect(readdirSync(join(session.root, 'generations'))).toEqual([]);
  });
  it.each(STAGING_FEEDS)('rejects an inconsistent version in %s', name => {
    const session = createStagingSession(); const candidate = fixture('0.5.701'); const feed = candidate.feeds[name] as any;
    (Array.isArray(feed) ? feed[0] : feed).version = '0.5.699';
    expect(() => stageCandidate(session, candidate)).toThrow(); expect(currentGeneration(session)).toBeNull();
  });
  it('revalidates staged bytes before activation', () => {
    const session = createStagingSession(); const id = stageCandidate(session, fixture('0.5.701'));
    const file = join(session.root, 'generations', id, 'updates/latest-linux.json'); const body = JSON.parse(readFileSync(file, 'utf8')); body.commit = 'bad1234'; writeFileSync(file, JSON.stringify(body));
    expect(() => activateCandidate(session, id, null)).toThrow(); expect(currentGeneration(session)).toBeNull();
  });
  it.each(['', 'not-a-commit'])('rejects a missing or invalid shared commit: %j', commit => {
    const session = createStagingSession(); const candidate = fixture('0.5.701');
    for (const name of STAGING_FEEDS.slice(0, 3)) (candidate.feeds[name] as any).commit = commit;
    expect(() => stageCandidate(session, candidate)).toThrow('commit'); expect(readdirSync(join(session.root, 'generations'))).toEqual([]);
  });
  it('counts fixture feed limits as UTF-8 bytes', () => {
    const session = createStagingSession(); const candidate = fixture('0.5.701');
    (candidate.feeds['latest.json'] as any).annotation = 'ő'.repeat(600_000);
    expect(() => stageCandidate(session, candidate)).toThrow('tiny local fixtures');
    expect(readdirSync(join(session.root, 'generations'))).toEqual([]);
  });
  it('requires an explicitly loopback-bound staging Caddy listener', () => {
    const caddy = readFileSync(join(import.meta.dirname, '../../../deploy/orqestria-web/Caddyfile.staging'), 'utf8');
    // Structural configuration boundary only; this does not stand in for Caddy adaptation/startup.
    expect(caddy).toMatch(/^\s*bind 127\.0\.0\.1\s*$/m);
  });
  it('rejects changed package bytes without switching the baseline', () => {
    const session = createStagingSession(); const old = stageCandidate(session, fixture('0.5.700')); activateCandidate(session, old, null);
    const next = stageCandidate(session, fixture('0.5.701'));
    writeFileSync(join(session.root, 'generations', next, 'packages/Orqestria-0.5.701-x64.AppImage'), 'altered fixture');
    expect(() => activateCandidate(session, next, old)).toThrow(); expect(currentGeneration(session)).toBe(old);
  });
  it('rejects redirected generation directories and unknown generation IDs', () => {
    const session = createStagingSession(); const next = stageCandidate(session, fixture('0.5.701'));
    const updates = join(session.root, 'generations', next, 'updates'); renameSync(updates, `${updates}-retained`); symlinkSync(`${updates}-retained`, updates, 'dir');
    expect(() => activateCandidate(session, next, null)).toThrow('owned real directory');
    expect(() => activateCandidate(session, '../outside', null)).toThrow('Unknown staged generation');
    expect(currentGeneration(session)).toBeNull();
  });
  it('rejects package names outside the fixed candidate file set', () => {
    const session = createStagingSession(); const candidate = fixture('0.5.701'); candidate.packages['../escape'] = Buffer.from('dummy');
    expect(() => stageCandidate(session, candidate)).toThrow('Incomplete staging packages'); expect(readdirSync(join(session.root, 'generations'))).toEqual([]);
  });
  it('refuses invalid ports and refuses to overwrite a prepared staging config', () => {
    const session = createStagingSession(); expect(() => writeStagingCaddyfile(session, 443)).toThrow('Invalid local staging port');
    const path = writeStagingCaddyfile(session, 8137); const previous = readFileSync(path, 'utf8');
    expect(() => writeStagingCaddyfile(session, 8138)).toThrow(); expect(readFileSync(path, 'utf8')).toBe(previous);
  });
  it('rejects a forged session instead of writing to a supplied directory', () => {
    expect(() => stageCandidate({ root: '/var/www/downloads' } as StagingSession, fixture('0.5.701'))).toThrow('Unknown local staging session');
  });
});
