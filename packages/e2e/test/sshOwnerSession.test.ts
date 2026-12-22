/** Real HTTP + built UI + Chrome. Only the SSH transport is a fixture; no server is contacted. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../../server/src/auth.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { gitText } from '../../server/src/git.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { detectProduction } from '../../server/src/publish/analysis/detect.ts';
import type { Json } from '../../server/src/publish/types.ts';
import type { SshTransport } from '../../server/src/publish/ssh/transport.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/ssh-owner-session');
const UI = resolve('../ui/dist');
let dir: string;
let rt: Runtime;
let owner: Server;
let preview: Server;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let ownerUrl: string;
let previewUrl: string;
let targetId: string;
let originalToken: string;
const pageErrors: string[] = [];
const provisioned: Array<{ password?: string; privateKey?: string; passphrase?: string }> = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function screenshot(name: string): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(100);
  await page.screenshot({ path: join(OUTPUT, name), fullPage: true });
}
beforeAll(async () => {
  dir = scratchDir();
  const unexpected = async (): Promise<never> => { throw new Error('Browser pairing test must not execute a remote operation'); };
  const transport: SshTransport = {
    probeFingerprint: async () => `SHA256:${'a'.repeat(43)}`,
    inspect: async (connection) => ({ authenticated: true, runnerVersion: '1', targetId: connection.targetId, os: { id: 'ubuntu', version: '24.04', supported: true }, docker: false, compose: false, freeBytes: 10 * 1024 ** 3, ports: { http: true, https: true }, activeRelease: null, previousRelease: null, ready: false, database: null }),
    execute: unexpected, upload: unexpected,
    provision: async (_connection, credentials) => { provisioned.push({ ...credentials }); },
  };
  rt = makeRuntime(dir, {}, { publishSshTransport: transport, enableManagedSsh: async () => {
    writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n');
    rotateOwnerToken(rt.config.tokenPath);
    return true;
  } });
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'SSH browser fixture' }, 'owner');
  const sha = await gitText(repo, ['rev-parse', 'HEAD']);
  const analysis = detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'init', date: new Date().toISOString() });
  const saved = rt.publish.store.saveAnalysis({ projectId: project.id, commitSha: sha, state: 'done', result: analysis as unknown as Json });
  targetId = rt.publish.store.createTarget({ projectId: project.id, environment: 'test', provider: 'ssh_docker', analysisId: saved.id,
    wizard: { version: 1, answers: { 'project.summary': true, 'hosting.has': 'yes', 'hosting.kind': 'own_server' }, history: ['project.summary', 'hosting.has', 'hosting.kind'], current: 'connect.ssh' } }).id;
  originalToken = loadOrCreateToken(rt.config.tokenPath);
  owner = createHttpServer(rt, { token: originalToken, uiDir: UI });
  ownerUrl = await listen(owner);
  preview = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Untrusted preview fixture</title><h1>Preview</h1>'));
  previewUrl = await listen(preview);
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
  // Fail closed for accidental external requests: the fixture should only use these local origins.
  await context.route('**/*', (route) => [ownerUrl, previewUrl].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await context.addInitScript((projectId) => { localStorage.setItem('orqestria.project', projectId); localStorage.setItem('orqestria.locale', 'hu'); }, project.id);
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  mkdirSync(OUTPUT, { recursive: true });
});
afterAll(async () => {
  await browser?.close();
  for (const server of [owner, preview]) if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  if (rt) { await rt.publish.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

describe('SSH owner authority in the actual browser', () => {
  it('pairs through the wizard’s one-use path, survives reload and remains private to the exact origin and tab', async () => {
    await page.goto(`${ownerUrl}/app/#/publish/setup/test`);
    await page.waitForSelector('[data-ssh-stage="server"]');
    expect(await page.evaluate(() => sessionStorage.getItem('orqestria.owner-token'))).toBe(originalToken);
    await page.locator('#pub-ssh-host').fill('ssh root@server.example');
    await page.locator('#publish-next').click();
    await page.waitForSelector('[data-ssh-stage="access"]');
    const generated = page.waitForResponse((res) => res.url() === `${ownerUrl}/api/publish/targets/${targetId}/ssh/actions` && res.request().postDataJSON()?.action === 'generate_key');
    const pairing = page.waitForRequest((request) => request.url().startsWith(`${ownerUrl}/owner-session?ticket=`));
    await page.locator('#publish-next').click();
    const response = await generated;
    const pairingUrl = (await pairing).url();
    expect(new URL(pairingUrl).pathname + new URL(pairingUrl).search).toMatch(/^\/owner-session\?ticket=[a-f0-9]{64}$/);
    expect(response.headers()['set-cookie']).toBeUndefined();
    await page.waitForFunction((oldToken) => { const token = sessionStorage.getItem('orqestria.owner-token'); return !!token && token !== oldToken; }, originalToken);
    await page.waitForURL(`${ownerUrl}/app/#/publish/setup/test`);
    await page.waitForSelector('#pub-ssh-trust');
    const currentToken = readFileSync(rt.config.tokenPath, 'utf8').trim();
    expect(currentToken).not.toBe(originalToken);
    expect(await page.evaluate(() => sessionStorage.getItem('orqestria.owner-token'))).toBe(currentToken);
    expect(await page.locator('meta[name="orqestria-token"]').getAttribute('content')).toBe('');
    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(await context.cookies()).toEqual([]);
    // The same one-use URL cannot pair a second browser or replay its authority.
    expect((await context.request.get(pairingUrl)).status()).toBe(401);
    expect(await (await fetch(`${ownerUrl}/app/`)).text()).not.toContain(currentToken);
    expect((await fetch(`${ownerUrl}/api/projects`, { headers: { Authorization: `Bearer ${originalToken}` } })).status).toBe(401);

    const projectsLoaded = page.waitForResponse((res) => res.url() === `${ownerUrl}/api/projects` && res.request().headers().authorization === `Bearer ${currentToken}`);
    await page.reload();
    expect((await projectsLoaded).status()).toBe(200);
    await page.waitForSelector('#pub-ssh-trust');
    await screenshot('paired-desktop.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot('paired-mobile.png');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('.cai-menu-btn--topbar').click();
    expect(await page.locator('#cai-sidebar').isVisible()).toBe(true);
    expect(await page.locator('#nav-publish').isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    expect(await page.locator('#cai-sidebar').isVisible()).toBe(false);
    expect(await page.locator('.cai-menu-btn--topbar').evaluate((element) => element === document.activeElement)).toBe(true);

    const other = await context.newPage();
    await other.goto(previewUrl);
    const previewAccess = await other.evaluate(async (url) => ({
      storage: sessionStorage.getItem('orqestria.owner-token'), cookie: document.cookie,
      ownerReadable: await fetch(`${url}/app/`, { credentials: 'include' }).then(() => true, () => false),
      apiReadable: await fetch(`${url}/api/projects`, { credentials: 'include' }).then(() => true, () => false),
    }), ownerUrl);
    expect(previewAccess).toEqual({ storage: null, cookie: '', ownerReadable: false, apiReadable: false });
    // A fresh tab at the owner origin also needs pairing; browser cookies cannot confer authority.
    await other.goto(`${ownerUrl}/app/`);
    // The unpaired app may still navigate itself once after load; read the page it settles on.
    const unpairedToken = async (attempt = 0): Promise<string | null> => {
      try { return await other.evaluate(() => sessionStorage.getItem('orqestria.owner-token')); } catch (error) {
        if (attempt >= 3 || !String(error).includes('Execution context was destroyed')) throw error;
        await other.waitForLoadState('load'); return unpairedToken(attempt + 1);
      }
    };
    expect(await unpairedToken()).toBeNull();
    expect(await other.locator('meta[name="orqestria-token"]').getAttribute('content')).toBe('');
    expect((await context.request.get(`${ownerUrl}/api/projects`)).status()).toBe(401);
    // Continue to the real backend's permissions screen, using only the fixture inspection response.
    await page.locator('#pub-ssh-trust').check();
    const trusted = page.waitForResponse((res) => res.url().endsWith('/ssh/actions') && res.request().postDataJSON()?.action === 'trust');
    await page.locator('#publish-next').click(); await trusted;
    // After the fingerprint, the owner's own login installs access once; it is sent to the transport and kept nowhere.
    await page.waitForSelector('#pub-ssh-provision-password');
    await screenshot('access-provision-mobile.png');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // A resize redraws the wizard; typed secrets live only in the page's fields, so fill after it settles.
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.waitForTimeout(300);
    await page.locator('#pub-ssh-provision-password').fill('Hunter2-secret');
    await screenshot('access-provision-desktop.png');
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300);
    await page.locator('#pub-ssh-provision-password').fill('Hunter2-secret');
    const installed = page.waitForResponse((res) => res.url().endsWith('/ssh/actions') && res.request().postDataJSON()?.action === 'provision');
    await page.locator('#publish-next').click();
    expect((await installed).status()).toBe(200);
    expect(provisioned).toEqual([{ password: 'Hunter2-secret' }]);
    await page.waitForSelector('[data-ssh-stage="permissions"]');
    expect(await page.content()).not.toContain('Hunter2-secret');
    expect(await page.locator('.pub-ssh-permissions').textContent()).toContain('Ezek a jogok a csapat szerveres eszközeit szabályozzák.');
    await screenshot('permissions-mobile.png');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    expect(await page.locator('#cai-sidebar').isVisible()).toBe(true);
    await screenshot('permissions-desktop.png');
    expect(pageErrors).toEqual([]);
    writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ actualHttpAndBuiltUi: true, sshTransport: 'fixture', oneUsePairing: true, reloadAuthenticated: true, previewPortIsolated: true, freshTabUnpaired: true, cookies: 0, mobileOverflow: false, mobileMenuAccessible: true, desktopPreferenceRestored: true, appAccessExplanationVisible: true, pageErrors }, null, 2));
    await other.close();
  });
});
