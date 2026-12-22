import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSitesAgentServer,
  renderPhpFpmPoolConfig,
  renderSiteCaddyConfig,
  runDailySlotBackups,
  verifyAgentSignature,
} from '../src/agent.ts';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'orq-sites-agent-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

/** Minimal pure-Buffer ZIP builder for test fixtures (supports deflate & custom Unix mode bits). */
function buildTestZip(entries: Array<{ name: string; content: Buffer; unixMode?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.content);
    const crc = crc32(entry.content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    const mode = entry.unixMode ?? 0o100644;
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

describe('Shared VPS agent security, config rendering, and atomic deployment', () => {
  it('verifies HMAC-SHA256 signatures and rejects stale replay timestamps', () => {
    const secret = 'super-secret-32-byte-hmac-key-ok';
    const now = 1_760_000_000;
    const body = '{"siteId":"site_01j9zzzzzzzzzzzzzzzzzzzzzz"}';
    const sig = 'sha256=' + createHmac('sha256', secret).update(`${now}.POST./v1/sites/x/sync.${body}`).digest('hex');

    const request = { method: 'POST', path: '/v1/sites/x/sync' };
    expect(verifyAgentSignature(request, body, String(now), sig, secret, now + 10)).toBe(true);
    expect(verifyAgentSignature(request, body + ' ', String(now), sig, secret, now + 10)).toBe(false);
    expect(verifyAgentSignature(request, body, String(now), sig, secret, now + 120)).toBe(false);
    // A signature is for its own method and path: it cannot be replayed as a delete or against another site.
    expect(verifyAgentSignature({ method: 'DELETE', path: '/v1/sites/x/sync' }, body, String(now), sig, secret, now + 10)).toBe(false);
    expect(verifyAgentSignature({ method: 'POST', path: '/v1/sites/y/sync' }, body, String(now), sig, secret, now + 10)).toBe(false);
    // The old signature over the body alone is no longer accepted.
    const old = 'sha256=' + createHmac('sha256', secret).update(`${now}.${body}`).digest('hex');
    expect(verifyAgentSignature(request, body, String(now), old, secret, now + 10)).toBe(false);
  });

  it('generates hardened Caddy and PHP-FPM configs enforcing static vs PHP+SQLite boundaries and cookie stripping', () => {
    const staticCaddy = renderSiteCaddyConfig({
      siteId: 'site_01j9aaaaaaaaaaaaaaaaaaaaaa',
      hostname: 'calc.apps.orqestria.com',
      customDomain: 'calc.client.hu',
      phpEnabled: false,
      servingAllowed: true,
      sitesRoot: '/srv/orqestria-sites/slots',
      phpSocketDir: '/run/php',
    });

    expect(staticCaddy).toContain('calc.apps.orqestria.com, calc.client.hu');
    expect(staticCaddy).toContain('respond @blocked_scripts 403');
    expect(staticCaddy).not.toContain('php_fastcgi');
    expect(staticCaddy).toContain('header Set-Cookie "(?i);\\s*domain\\s*=\\s*\\.?((apps\\.)?orqestria\\.com)" ""');
    // Browsers trim spaces around "=", so the strip must catch the spaced spelling too.
    const stripPattern = /header Set-Cookie "\(\?i\)(.+)" ""/.exec(staticCaddy)?.[1] ?? '';
    const strip = new RegExp(stripPattern, 'i');
    for (const cookie of ['s=1; Domain=apps.orqestria.com', 's=1; Domain =apps.orqestria.com', 's=1;domain = .orqestria.com']) {
      expect(strip.test(cookie)).toBe(true);
    }
    expect(strip.test('s=1; Path=/')).toBe(false);

    const phpCaddy = renderSiteCaddyConfig({
      siteId: 'site_01j9bbbbbbbbbbbbbbbbbbbbbb',
      hostname: 'form.apps.orqestria.com',
      customDomain: null,
      phpEnabled: true,
      servingAllowed: true,
      sitesRoot: '/srv/orqestria-sites/slots',
      phpSocketDir: '/run/php',
    });

    expect(phpCaddy).toContain('php_fastcgi unix//run/php/site_01j9bbbbbbbbbbbbbbbbbbbbbb.sock {');
    expect(phpCaddy).toContain('resolve_root_symlink');

    const pool = renderPhpFpmPoolConfig({
      siteId: 'site_01j9bbbbbbbbbbbbbbbbbbbbbb',
      linuxUser: 'site_20001',
      sitesRoot: '/srv/orqestria-sites/slots',
      phpSocketDir: '/run/php',
    });
    expect(pool).toContain('pm = ondemand');
    const slot = '/srv/orqestria-sites/slots/site_01j9bbbbbbbbbbbbbbbbbbbbbb';
    // No shared /tmp: every slot gets its own private temp folder for uploads, sessions and temp files.
    expect(pool).toContain(`php_admin_value[open_basedir] = ${slot}/public:${slot}/releases:${slot}/data:${slot}/tmp`);
    expect(pool).not.toMatch(/:\/tmp\b/);
    expect(pool).toContain(`php_admin_value[upload_tmp_dir] = ${slot}/tmp`);
    expect(pool).toContain(`php_admin_value[sys_temp_dir] = ${slot}/tmp`);
    expect(pool).toContain(`php_admin_value[session.save_path] = ${slot}/tmp`);
    expect(pool).toContain(`env[TMPDIR] = ${slot}/tmp`);
    // The shared opcache must not list or reset other slots' scripts, and no mail path may spawn sendmail.
    const disabled = /disable_functions\] = (.+)/.exec(pool)?.[1]?.split(',') ?? [];
    for (const fn of ['opcache_get_status', 'opcache_get_configuration', 'opcache_reset', 'opcache_invalidate', 'opcache_compile_file', 'opcache_is_script_cached', 'mb_send_mail', 'mail']) {
      expect(disabled).toContain(fn);
    }
    expect(pool).toContain('php_admin_value[user_ini.filename] = ""');
    expect(pool).toContain('php_admin_flag[opcache.revalidate_path] = on');
    expect(pool).toContain('php_admin_value[opcache.revalidate_freq] = 0');
    expect(pool).toContain('php_admin_value[realpath_cache_ttl] = 0');
    expect(pool).toContain('env[ORQ_DATA_DIR] = /srv/orqestria-sites/slots/site_01j9bbbbbbbbbbbbbbbbbbbbbb/data');
  });

  it('atomically swaps releases, preserves data/app.sqlite across deploys, blocks ZIP symlinks/traversals, and purges on delete', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const caddyDir = join(root, 'caddy');
    const fpmDir = join(root, 'fpm');
    const secret = 'agent-test-hmac-secret-999999999';

    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: caddyDir,
      phpFpmPoolDir: fpmDir,
    });

    const siteId = 'site_01j9cccccccccccccccccccccc';

    async function signedSend(method: string, path: string, payload: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-sites-timestamp': ts,
          'x-sites-signature-v2': sig,
        },
        body: raw,
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    }

    try {
      // 1. Deploy v1
      const zipV1 = buildTestZip([
        { name: 'index.php', content: Buffer.from('<?php echo "v1";') },
      ]);
      const dep1 = await signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        slug: 'my-php',
        hostname: 'my-php.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 400 * 1024 * 1024,
        version: 1,
        digest: 'abc1',
        archiveBase64: zipV1.toString('base64'),
      });
      expect(dep1.status).toBe(200);
      expect(readFileSync(join(slotsDir, siteId, 'public', 'index.php'), 'utf8')).toBe('<?php echo "v1";');
      expect(existsSync(join(caddyDir, `${siteId}.caddy`))).toBe(true);
      expect(existsSync(join(fpmDir, `${siteId}.conf`))).toBe(true);

      // Simulate runtime SQLite database written inside private data/ folder
      const sqliteFile = join(slotsDir, siteId, 'data', 'app.sqlite');
      writeFileSync(sqliteFile, Buffer.alloc(2048, 7));

      // 2. Deploy v2 -> swaps public symlink AND preserves data/app.sqlite AND accounts for data/ bytes!
      const zipV2 = buildTestZip([
        { name: 'index.php', content: Buffer.from('<?php echo "version-two";') },
      ]);
      const dep2 = await signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        slug: 'my-php',
        hostname: 'my-php.apps.orqestria.com',
        customDomain: 'live.client.hu',
        phpEnabled: true,
        quotaBytes: 400 * 1024 * 1024,
        version: 2,
        digest: 'abc2',
        archiveBase64: zipV2.toString('base64'),
      });
      expect(dep2.status).toBe(200);
      expect(readFileSync(join(slotsDir, siteId, 'public', 'index.php'), 'utf8')).toBe('<?php echo "version-two";');
      expect(readFileSync(sqliteFile).length).toBe(2048);
      expect(Number(dep2.json.totalUsedBytes)).toBeGreaterThanOrEqual(2048 + 25);

      // 3. Reject symlink inside ZIP at agent layer too (defense-in-depth)
      const symlinkZip = buildTestZip([
        { name: 'leak', content: Buffer.from('/etc/passwd'), unixMode: 0o120777 },
      ]);
      const bad = await signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        slug: 'my-php',
        hostname: 'my-php.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 400 * 1024 * 1024,
        version: 3,
        digest: 'bad',
        archiveBase64: symlinkZip.toString('base64'),
      });
      expect(bad.status).toBe(422);

      // 4. Delete site purges directory and configs
      mkdirSync(join(slotsDir, siteId), { recursive: true });
      const del = await signedSend('DELETE', `/v1/sites/${siteId}`, { siteId });
      expect(del.status).toBe(200);
      expect(existsSync(join(slotsDir, siteId))).toBe(false);
      expect(existsSync(join(caddyDir, `${siteId}.caddy`))).toBe(false);
      expect(existsSync(join(fpmDir, `${siteId}.conf`))).toBe(false);
    } finally {
      await agent.close();
    }
  });

  it('retains active + 2 previous versions, snapshots SQLite before swap, and supports non-destructive + DB rollback', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const caddyDir = join(root, 'caddy');
    const fpmDir = join(root, 'fpm');
    const secret = 'rollback-test-hmac-secret-1234567890';

    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: caddyDir,
      phpFpmPoolDir: fpmDir,
    });

    const staticSiteId = 'site_01j9dddddddddddddddddddddd';
    const phpSiteId = 'site_01j9eeeeeeeeeeeeeeeeeeeeee';

    async function signedSend(method: string, path: string, payload: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-sites-timestamp': ts,
          'x-sites-signature-v2': sig,
        },
        body: raw,
      });
      const json = (await res.json()) as Record<string, unknown>;
      return { status: res.status, json };
    }

    try {
      // Case A: Static HTML site — deploy v1..v4, verify active v4 + 2 previous (v3, v2) retained, v1 pruned, quota excludes history
      for (const ver of [1, 2, 3, 4]) {
        const html = `<!doctype html><h1>Release ${ver}</h1>`;
        const zip = buildTestZip([{ name: 'index.html', content: Buffer.from(html) }]);
        const dep = await signedSend('POST', `/v1/sites/${staticSiteId}/deploy`, {
          siteId: staticSiteId,
          hostname: 'landing.apps.orqestria.com',
          customDomain: null,
          phpEnabled: false,
          quotaBytes: 15 * 1024 * 1024,
          version: ver,
          archiveBase64: zip.toString('base64'),
        });
        expect(dep.status).toBe(200);
        expect(dep.json.totalUsedBytes).toBe(Buffer.byteLength(html));
      }

      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v4'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v3'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v2'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v1'))).toBe(false);

      // Rollback static site to v2 -> creates v5 from v2, retains v5 + v4 + v3
      const rbStatic = await signedSend('POST', `/v1/sites/${staticSiteId}/rollback`, {
        siteId: staticSiteId,
        hostname: 'landing.apps.orqestria.com',
        customDomain: null,
        phpEnabled: false,
        quotaBytes: 15 * 1024 * 1024,
        targetVersion: 2,
        newVersion: 5,
        restoreDatabase: false,
      });
      expect(rbStatic.status).toBe(200);
      expect(readFileSync(join(slotsDir, staticSiteId, 'public', 'index.html'), 'utf8')).toBe('<!doctype html><h1>Release 2</h1>');
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v5'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v4'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v3'))).toBe(true);
      expect(existsSync(join(slotsDir, staticSiteId, 'releases', 'v2'))).toBe(false);

      // Case B: Stateful PHP + SQLite site — default rollback preserves live DB; explicit restoreDatabase backs up pre-rollback DB first
      for (const ver of [1, 2, 3]) {
        const zip = buildTestZip([{ name: 'index.php', content: Buffer.from(`<?php echo "app-v${ver}";`) }]);
        const dep = await signedSend('POST', `/v1/sites/${phpSiteId}/deploy`, {
          siteId: phpSiteId,
          hostname: 'crm.apps.orqestria.com',
          customDomain: null,
          phpEnabled: true,
          quotaBytes: 200 * 1024 * 1024,
          version: ver,
          archiveBase64: zip.toString('base64'),
        });
        expect(dep.status).toBe(200);
        writeFileSync(join(slotsDir, phpSiteId, 'data', 'app.sqlite'), `rows-from-v${ver}`);
      }

      // Snapshots for v1 and v2 were captured right before v2 and v3 swapped in
      expect(readFileSync(join(slotsDir, phpSiteId, 'snapshots', 'v1', 'app.sqlite'), 'utf8')).toBe('rows-from-v1');
      expect(readFileSync(join(slotsDir, phpSiteId, 'snapshots', 'v2', 'app.sqlite'), 'utf8')).toBe('rows-from-v2');

      // 1) Rollback code to v1 WITHOUT touching live database (rows-from-v3 stays live!)
      const rbCodeOnly = await signedSend('POST', `/v1/sites/${phpSiteId}/rollback`, {
        siteId: phpSiteId,
        hostname: 'crm.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        targetVersion: 1,
        newVersion: 4,
        restoreDatabase: false,
      });
      expect(rbCodeOnly.status).toBe(200);
      expect(readFileSync(join(slotsDir, phpSiteId, 'public', 'index.php'), 'utf8')).toBe('<?php echo "app-v1";');
      expect(readFileSync(join(slotsDir, phpSiteId, 'data', 'app.sqlite'), 'utf8')).toBe('rows-from-v3');
      // v3's database was also snapshotted before swapping to v4!
      expect(readFileSync(join(slotsDir, phpSiteId, 'snapshots', 'v3', 'app.sqlite'), 'utf8')).toBe('rows-from-v3');

      // 2) Rollback to v2 WITH restoreDatabase: true -> preserves rows-from-v3 in snapshots/pre-rollback/app.sqlite, restores rows-from-v2
      const rbWithDb = await signedSend('POST', `/v1/sites/${phpSiteId}/rollback`, {
        siteId: phpSiteId,
        hostname: 'crm.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        targetVersion: 2,
        newVersion: 5,
        restoreDatabase: true,
      });
      expect(rbWithDb.status).toBe(200);
      expect(rbWithDb.json.databaseRestored).toBe(true);
      expect(readFileSync(join(slotsDir, phpSiteId, 'public', 'index.php'), 'utf8')).toBe('<?php echo "app-v2";');
      expect(readFileSync(join(slotsDir, phpSiteId, 'data', 'app.sqlite'), 'utf8')).toBe('rows-from-v2');
      expect(readFileSync(join(slotsDir, phpSiteId, 'snapshots', 'pre-rollback', 'app.sqlite'), 'utf8')).toBe('rows-from-v3');

      // Unknown pruned version without fallback archive returns 404
      const missing = await signedSend('POST', `/v1/sites/${phpSiteId}/rollback`, {
        siteId: phpSiteId,
        hostname: 'crm.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        targetVersion: 99,
        newVersion: 6,
        restoreDatabase: false,
      });
      expect(missing.status).toBe(404);
    } finally {
      await agent.close();
    }
  });

  it('moves the restored version to the new number so the replaced and the oldest version both stay restorable', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const secret = 'rollback-keep-hmac-secret-1234567890';
    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: join(root, 'caddy'),
      phpFpmPoolDir: join(root, 'fpm'),
    });
    const siteId = 'site_01j9kkkkkkkkkkkkkkkkkkkkkk';
    async function signedSend(path: string, payload: unknown): Promise<number> {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.POST.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sites-timestamp': ts, 'x-sites-signature-v2': sig },
        body: raw,
      });
      return res.status;
    }
    const base = { siteId, hostname: 'keep.apps.orqestria.com', customDomain: null, phpEnabled: false, quotaBytes: 15 * 1024 * 1024 };
    const release = (ver: number) => readFileSync(join(slotsDir, siteId, 'releases', `v${ver}`, 'index.html'), 'utf8');

    try {
      for (const ver of [1, 2, 3]) {
        const zip = buildTestZip([{ name: 'index.html', content: Buffer.from(`content-${ver}`) }]);
        expect(await signedSend(`/v1/sites/${siteId}/deploy`, { ...base, version: ver, archiveBase64: zip.toString('base64') })).toBe(200);
      }

      // Restoring v2 while v3 is live: v2 becomes v4, v3 (replaced) and v1 (oldest) must both survive.
      expect(await signedSend(`/v1/sites/${siteId}/rollback`, { ...base, targetVersion: 2, newVersion: 4 })).toBe(200);
      expect(readFileSync(join(slotsDir, siteId, 'public', 'index.html'), 'utf8')).toBe('content-2');
      expect(release(4)).toBe('content-2');
      expect(release(3)).toBe('content-3');
      expect(release(1)).toBe('content-1');
      expect(existsSync(join(slotsDir, siteId, 'releases', 'v2'))).toBe(false);
    } finally {
      await agent.close();
    }
  });

  it('provisions on-demand TLS placeholder proxy before first deploy and switches to file_server after deploy', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const caddyDir = join(root, 'caddy');
    const fpmDir = join(root, 'fpm');
    const secret = 'agent-test-hmac-secret-999999999';
    const siteId = 'site_01j9empty00000000000000000';
    // A slot an older agent left closed to everyone but root: the web server could not enter it.
    const legacySlot = join(slotsDir, 'site_01j9legacy0000000000000000');
    mkdirSync(join(legacySlot, 'data'), { recursive: true });
    chmodSync(legacySlot, 0o700);
    const modeOf = (p: string) => statSync(p).mode & 0o777;

    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: caddyDir,
      phpFpmPoolDir: fpmDir,
    });

    async function signedSend(method: string, path: string, payload: unknown) {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-sites-timestamp': ts,
          'x-sites-signature-v2': sig,
        },
        body: raw,
      });
      return { status: res.status };
    }

    try {
      // 1) Syncing a newly reserved slot before any release is deployed must configure on_demand TLS + placeholder proxy
      const syncBefore = await signedSend('POST', `/v1/sites/${siteId}/sync`, {
        siteId,
        hostname: 'teszt3.apps.orqestria.com',
        customDomain: 'teszt3.client.hu',
        phpEnabled: true,
        servingAllowed: true,
      });
      expect(syncBefore.status).toBe(200);
      // The web server (another user) must be able to pass through the slot to reach public/,
      // while data/ stays private.
      expect(modeOf(join(slotsDir, siteId))).toBe(0o711);
      expect(modeOf(join(slotsDir, siteId, 'data'))).toBe(0o700);
      expect(modeOf(legacySlot)).toBe(0o711);

      const caddyBefore = readFileSync(join(caddyDir, `${siteId}.caddy`), 'utf8');
      expect(caddyBefore).toContain('teszt3.apps.orqestria.com, teszt3.client.hu');
      expect(caddyBefore).toContain('on_demand');
      expect(caddyBefore).toContain('/hosting/site-placeholder');
      expect(caddyBefore).not.toContain('file_server');
      expect(caddyBefore).not.toContain('php_fastcgi');

      // 2) Deploying v1 switches the Caddy virtual host to serve the release root
      const zip = buildTestZip([{ name: 'index.php', content: Buffer.from('<?php echo "ready";') }]);
      const dep = await signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        hostname: 'teszt3.apps.orqestria.com',
        customDomain: 'teszt3.client.hu',
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        version: 1,
        archiveBase64: zip.toString('base64'),
      });
      expect(dep.status).toBe(200);

      const caddyAfter = readFileSync(join(caddyDir, `${siteId}.caddy`), 'utf8');
      expect(caddyAfter).toContain('file_server');
      expect(caddyAfter).toContain('php_fastcgi');
      expect(caddyAfter).not.toContain('/hosting/site-placeholder');

      // 3) Re-syncing after v1 is live preserves file_server + php_fastcgi
      const syncAfter = await signedSend('POST', `/v1/sites/${siteId}/sync`, {
        siteId,
        hostname: 'teszt3.apps.orqestria.com',
        customDomain: 'teszt3.client.hu',
        phpEnabled: true,
        servingAllowed: true,
      });
      expect(syncAfter.status).toBe(200);
      expect(readFileSync(join(caddyDir, `${siteId}.caddy`), 'utf8')).toContain('file_server');
    } finally {
      await agent.close();
    }
  });

  it('keeps daily per-slot backups for 7 days and restores files, and the data folder only on request, without losing the live state', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const backupsDir = join(root, 'backups');
    const secret = 'daily-backup-test-hmac-secret-1234567890';
    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: join(root, 'caddy'),
      phpFpmPoolDir: join(root, 'fpm'),
      backupsDir,
    });
    const siteId = 'site_01j9ffffffffffffffffffffff';
    const emptySiteId = 'site_01j9gggggggggggggggggggggg';

    async function signedSend(method: string, path: string, payload?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
      const raw = payload === undefined ? '' : JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sites-timestamp': ts, 'x-sites-signature-v2': sig },
        body: payload === undefined ? undefined : raw,
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    }
    const deploy = (ver: number) =>
      signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        hostname: 'shop.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        version: ver,
        archiveBase64: buildTestZip([{ name: 'index.php', content: Buffer.from(`<?php echo "v${ver}";`) }]).toString('base64'),
      });
    const site = { siteId, hostname: 'shop.apps.orqestria.com', customDomain: null, phpEnabled: true, quotaBytes: 200 * 1024 * 1024 };

    try {
      expect((await deploy(1)).status).toBe(200);
      writeFileSync(join(slotsDir, siteId, 'data', 'app.sqlite'), 'orders-day-1');
      writeFileSync(join(slotsDir, siteId, 'data', 'upload.txt'), 'photo-day-1');
      mkdirSync(join(slotsDir, emptySiteId, 'data'), { recursive: true });

      const day1 = runDailySlotBackups({ slotsDir, backupsDir, now: new Date('2026-11-01T03:15:00Z') });
      expect(day1.created).toEqual([siteId]);
      // A second run on the same day keeps the first copy.
      expect(runDailySlotBackups({ slotsDir, backupsDir, now: new Date('2026-11-01T09:00:00Z') }).created).toEqual([]);

      expect((await deploy(2)).status).toBe(200);
      writeFileSync(join(slotsDir, siteId, 'data', 'app.sqlite'), 'orders-day-2');
      for (let day = 2; day <= 9; day++) {
        runDailySlotBackups({ slotsDir, backupsDir, now: new Date(`2026-11-0${day}T03:15:00Z`) });
      }

      const listed = await signedSend('GET', `/v1/sites/${siteId}/backups`);
      expect(listed.status).toBe(200);
      const backups = listed.json.backups as Array<Record<string, unknown>>;
      expect(backups.map((b) => b.id)).toEqual(['2026-11-09', '2026-11-08', '2026-11-07', '2026-11-06', '2026-11-05', '2026-11-04', '2026-11-03']);
      expect(backups[0]).toMatchObject({ releaseVersion: 2, hasData: true });
      expect((await signedSend('GET', `/v1/sites/${emptySiteId}/backups`)).json.backups).toEqual([]);

      // Pretend day 3's copy is the one before the mistake: write it back by hand.
      writeFileSync(join(backupsDir, siteId, '2026-11-03', 'files', 'index.php'), '<?php echo "good";');
      writeFileSync(join(backupsDir, siteId, '2026-11-03', 'data', 'app.sqlite'), 'orders-good');

      // Code only: the live data folder stays as it is.
      const codeOnly = await signedSend('POST', `/v1/sites/${siteId}/backups/restore`, { ...site, backupId: '2026-11-03', newVersion: 3, restoreData: false });
      expect(codeOnly.status).toBe(200);
      expect(codeOnly.json).toMatchObject({ ok: true, version: 3, restoredFromBackup: '2026-11-03', dataRestored: false });
      expect(readFileSync(join(slotsDir, siteId, 'public', 'index.php'), 'utf8')).toBe('<?php echo "good";');
      expect(readFileSync(join(slotsDir, siteId, 'data', 'app.sqlite'), 'utf8')).toBe('orders-day-2');

      // With data: the whole live data folder is kept in snapshots/pre-restore first.
      writeFileSync(join(slotsDir, siteId, 'data', 'later.txt'), 'written-after-backup');
      const withData = await signedSend('POST', `/v1/sites/${siteId}/backups/restore`, { ...site, backupId: '2026-11-03', newVersion: 4, restoreData: true });
      expect(withData.json).toMatchObject({ ok: true, version: 4, dataRestored: true });
      expect(readFileSync(join(slotsDir, siteId, 'data', 'app.sqlite'), 'utf8')).toBe('orders-good');
      expect(readFileSync(join(slotsDir, siteId, 'data', 'upload.txt'), 'utf8')).toBe('photo-day-1');
      expect(existsSync(join(slotsDir, siteId, 'data', 'later.txt'))).toBe(false);
      expect(readFileSync(join(slotsDir, siteId, 'snapshots', 'pre-restore', 'app.sqlite'), 'utf8')).toBe('orders-day-2');
      expect(readFileSync(join(slotsDir, siteId, 'snapshots', 'pre-restore', 'later.txt'), 'utf8')).toBe('written-after-backup');
      // The backup itself is untouched, so it can be used again.
      expect(readFileSync(join(backupsDir, siteId, '2026-11-03', 'data', 'app.sqlite'), 'utf8')).toBe('orders-good');

      const missing = await signedSend('POST', `/v1/sites/${siteId}/backups/restore`, { ...site, backupId: '2026-10-01', newVersion: 5 });
      expect(missing.status).toBe(404);
      const unsafe = await signedSend('POST', `/v1/sites/${siteId}/backups/restore`, { ...site, backupId: '../../etc', newVersion: 5 });
      expect(unsafe.status).toBe(422);

      // Deleting the slot keeps its copies for the operator; they age out after 7 days.
      expect((await signedSend('DELETE', `/v1/sites/${siteId}`)).status).toBe(200);
      expect(existsSync(join(backupsDir, siteId, '2026-11-09'))).toBe(true);
      runDailySlotBackups({ slotsDir, backupsDir, now: new Date('2026-11-12T03:15:00Z') });
      expect(existsSync(join(backupsDir, siteId, '2026-11-05'))).toBe(true);
      expect(existsSync(join(backupsDir, siteId, '2026-11-04'))).toBe(false);
      runDailySlotBackups({ slotsDir, backupsDir, now: new Date('2026-11-20T03:15:00Z') });
      expect(existsSync(join(backupsDir, siteId))).toBe(false);
    } finally {
      await agent.close();
    }
  });

  it('reports live disk capacity, backup footprint, and per-slot runtime storage on signed GET /v1/status', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const backupsDir = join(root, 'backups');
    const caddySitesDir = join(root, 'caddy');
    const phpFpmPoolDir = join(root, 'fpm');
    const secret = 'status-telemetry-test-hmac-secret-123456';
    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      backupsDir,
      caddySitesDir,
      phpFpmPoolDir,
    });

    async function signedSend(method: string, path: string, payload?: unknown, badSig = false) {
      const raw = payload === undefined ? '' : JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = badSig ? 'sha256=deadbeef' : 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sites-timestamp': ts, 'x-sites-signature-v2': sig },
        body: payload === undefined ? undefined : raw,
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    }

    try {
      expect((await signedSend('GET', '/v1/status', undefined, true)).status).toBe(401);

      const siteId = 'site_01j9hhhhhhhhhhhhhhhhhhhhhh';
      const zip = buildTestZip([
        { name: 'index.php', content: Buffer.from('<?php echo "hi";') },
      ]);
      const deployRes = await signedSend('POST', `/v1/sites/${siteId}/deploy`, {
        siteId,
        hostname: 'status-slot.apps.orqestria.com',
        customDomain: null,
        phpEnabled: true,
        quotaBytes: 200 * 1024 * 1024,
        version: 1,
        archiveBase64: zip.toString('base64'),
      });
      expect(deployRes.status).toBe(200);

      writeFileSync(join(slotsDir, siteId, 'data', 'app.sqlite'), Buffer.alloc(4096, 0x41));
      runDailySlotBackups({ slotsDir, backupsDir, now: new Date('2026-11-11T03:15:00Z') });

      const statusRes = await signedSend('GET', '/v1/status');
      expect(statusRes.status).toBe(200);
      expect(statusRes.json.ok).toBe(true);

      const disk = statusRes.json.disk as Record<string, number>;
      expect(disk.totalBytes).toBeGreaterThan(0);
      expect(disk.availableBytes).toBeGreaterThanOrEqual(0);
      expect(disk.usedPercent).toBeGreaterThanOrEqual(0);
      expect(disk.usedPercent).toBeLessThanOrEqual(100);

      const backups = statusRes.json.backups as Record<string, number>;
      expect(backups.slotCount).toBe(1);
      expect(backups.bytes).toBeGreaterThan(4096);

      const slots = statusRes.json.slots as Array<Record<string, unknown>>;
      expect(slots).toHaveLength(1);
      expect(slots[0]).toMatchObject({
        siteId,
        activeVersion: 1,
        dataBytes: 4096,
        caddyConfigPresent: true,
        phpPoolPresent: true,
      });
      expect(Number(slots[0]?.liveUsedBytes)).toBeGreaterThan(4096);
    } finally {
      await agent.close();
    }
  });

  it('keeps releases and the slot list unreadable to other slots and hands each new release to the OS hook before it goes live', async () => {
    const root = makeTempDir();
    const slotsDir = join(root, 'slots');
    const secret = 'agent-test-hmac-secret-999999999';
    const siteId = 'site_01j9perm000000000000000000';
    const modeOf = (p: string) => statSync(p).mode & 0o777;
    const ready: Array<{ siteId: string; releaseDir: string; phpEnabled: boolean; liveBefore: boolean }> = [];
    // A PHP slot an older agent set up with the shared /tmp gets today's pool and its own tmp on start.
    const legacyId = 'site_01j9legacyphp0000000000000';
    mkdirSync(join(slotsDir, legacyId, 'data'), { recursive: true });
    mkdirSync(join(root, 'fpm'), { recursive: true });
    writeFileSync(join(root, 'fpm', `${legacyId}.conf`), 'php_admin_value[open_basedir] = /x:/tmp\n');

    const agent = await createSitesAgentServer({
      host: '127.0.0.1',
      port: 0,
      secret,
      slotsDir,
      caddySitesDir: join(root, 'caddy'),
      phpFpmPoolDir: join(root, 'fpm'),
      onReleaseReady: (readySiteId, releaseDir, phpEnabled) => {
        // The hook runs while the previous release is still the live one.
        const live = existsSync(join(slotsDir, readySiteId, 'public', 'index.php'))
          ? readFileSync(join(slotsDir, readySiteId, 'public', 'index.php'), 'utf8')
          : null;
        ready.push({ siteId: readySiteId, releaseDir, phpEnabled, liveBefore: live === readFileSync(join(releaseDir, 'index.php'), 'utf8') });
      },
    });

    async function signedSend(method: string, path: string, payload: unknown) {
      const raw = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${raw}`).digest('hex');
      const res = await fetch(`http://127.0.0.1:${agent.port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-sites-timestamp': ts, 'x-sites-signature-v2': sig },
        body: raw,
      });
      return { status: res.status };
    }

    try {
      const base = { siteId, hostname: 'perm.apps.orqestria.com', customDomain: null, phpEnabled: true, quotaBytes: 200 * 1024 * 1024 };
      for (const version of [1, 2]) {
        const zip = buildTestZip([
          { name: 'index.php', content: Buffer.from(`<?php echo "v${version}";`) },
          { name: 'inc/config.php', content: Buffer.from('<?php $key = "secret";') },
        ]);
        const dep = await signedSend('POST', `/v1/sites/${siteId}/deploy`, { ...base, version, archiveBase64: zip.toString('base64') });
        expect(dep.status).toBe(200);
      }
      const rb = await signedSend('POST', `/v1/sites/${siteId}/rollback`, { ...base, targetVersion: 1, newVersion: 3 });
      expect(rb.status).toBe(200);

      // Other slots' users fall under "others": they may not list the slots or read any release.
      expect(modeOf(slotsDir)).toBe(0o711);
      expect(modeOf(join(slotsDir, siteId, 'releases'))).toBe(0o711);
      expect(modeOf(join(slotsDir, siteId, 'tmp'))).toBe(0o700);
      const live = join(slotsDir, siteId, 'releases', 'v3');
      expect(modeOf(live)).toBe(0o750);
      expect(modeOf(join(live, 'inc'))).toBe(0o750);
      expect(modeOf(join(live, 'inc', 'config.php'))).toBe(0o640);

      expect(readFileSync(join(root, 'fpm', `${legacyId}.conf`), 'utf8')).toContain(`${join(slotsDir, legacyId)}/tmp`);
      expect(modeOf(join(slotsDir, legacyId, 'tmp'))).toBe(0o700);

      expect(ready.map((r) => r.releaseDir)).toEqual([1, 2, 3].map((v) => join(slotsDir, siteId, 'releases', `v${v}`)));
      expect(ready.every((r) => r.siteId === siteId && r.phpEnabled && !r.liveBefore)).toBe(true);
    } finally {
      await agent.close();
    }
  });
});
