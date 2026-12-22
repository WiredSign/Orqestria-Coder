/** Actual HTTP + built UI. SSH responses and the published app are disposable local fixtures. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../../server/src/auth.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { git, gitText } from '../../server/src/git.ts';
import { detectProduction } from '../../server/src/publish/analysis/detect.ts';
import type { Json } from '../../server/src/publish/types.ts';
import type { SshInspection } from '../../server/src/publish/ssh/connection.ts';
import { SshTransportError, type SshTransport } from '../../server/src/publish/ssh/transport.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/ssh-wizard-journey');
let dir: string, rt: Runtime, owner: Server, published: Server, browser: Browser, context: BrowserContext, page: Page;
let origin: string, appUrl: string, projectId: string;
let installed = false, ready = false, activeRelease: string | null = null, attempts = 0;
const operations: string[] = [], errors: string[] = [];
const listen = async (server: Server) => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const screenshot = async (name: string) => { await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: true }); };

beforeAll(async () => {
  dir = scratchDir(); mkdirSync(OUTPUT, { recursive: true });
  published = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html', 'X-Orqestria-Release': activeRelease ?? '' }).end('<h1>Disposable published application</h1>'));
  appUrl = await listen(published);
  const inspection = (targetId: string): SshInspection => ({ authenticated: true, runnerVersion: '1', targetId,
    os: { id: 'ubuntu', version: '24.04', supported: true }, docker: ready, compose: ready, ready,
    freeBytes: 10 * 1024 ** 3, ports: { http: true, https: true }, activeRelease, previousRelease: null, database: null });
  const transport: SshTransport = {
    probeFingerprint: async () => `SHA256:${'a'.repeat(43)}`,
    inspect: async connection => { if (!installed) throw new SshTransportError('authentication'); return inspection(connection.targetId); },
    upload: async (_connection, _key, request) => {
      operations.push('release.upload'); expect(request.files.some(file => file.path === 'Dockerfile')).toBe(true);
      return { ok: true, state: 'succeeded', operationId: request.operationId, result: {} };
    },
    execute: async (connection, _key, request) => {
      operations.push(request.operation);
      if (request.operation === 'server.bootstrap') {
        attempts++;
        if (attempts === 1) return { ok: false, state: 'failed', operationId: request.operationId, result: {}, error: 'fixture_setup_failed' };
        ready = true;
      }
      if (request.operation === 'app.publish') activeRelease = String(request.payload?.['releaseId']);
      return { ok: true, state: 'succeeded', operationId: request.operationId,
        result: request.operation === 'server.inspect' ? inspection(connection.targetId) as unknown as Record<string, Json>
          : request.operation === 'app.publish' ? { releaseId: activeRelease, url: appUrl } : {} };
    },
  };
  rt = makeRuntime(dir, {}, { publishSshTransport: transport, enableManagedSsh: async () => {
    writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n'); rotateOwnerToken(rt.config.tokenPath); return true;
  } });
  const repo = await makeRepo(dir);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'wizard-fixture', scripts: { start: 'node server.js' } }));
  writeFileSync(join(repo, 'server.js'), "require('node:http').createServer((_req,res)=>res.end('fixture')).listen(3000);\n");
  writeFileSync(join(repo, 'Dockerfile'), 'FROM node:24-alpine\nCOPY . /app\nWORKDIR /app\nEXPOSE 3000\nCMD ["node", "server.js"]\n');
  await git(repo, ['add', 'package.json', 'server.js', 'Dockerfile']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Browser fixture']);
  const project = await rt.projects.register({ repoPath: repo, name: 'SSH wizard journey' }, 'owner'); projectId = project.id;
  const sha = await gitText(repo, ['rev-parse', 'HEAD']);
  const analysis = detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'Browser fixture', date: new Date().toISOString() });
  rt.publish.store.saveAnalysis({ projectId, commitSha: sha, state: 'done', result: analysis as unknown as Json });
  owner = createHttpServer(rt, { token: loadOrCreateToken(rt.config.tokenPath), uiDir: resolve('../ui/dist') }); origin = await listen(owner);
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/*', route => [origin, appUrl].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await context.addInitScript(id => { localStorage.setItem('orqestria.project', id); localStorage.setItem('orqestria.locale', 'hu'); }, projectId);
  page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
});
afterAll(async () => {
  await browser?.close();
  for (const server of [owner, published]) if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { await rt.publish.idle(); rt.close(); }
  if (dir) cleanup(dir);
});

it('walks from hosting choice through key setup, failed setup recovery, permissions and first publication', async () => {
  await page.goto(`${origin}/app/#/publish/setup/test`);
  await page.locator('#publish-next').click();
  await page.getByText('Igen, van tárhelyem', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.getByText('Saját szerver', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.locator('#pub-ssh-host').fill('ssh root@127.0.0.1 -p 22222'); await page.locator('#publish-next').click();
  await page.waitForSelector('[data-ssh-stage="access"]'); await page.locator('#publish-next').click();
  await page.waitForSelector('#pub-ssh-trust');
  expect(await page.locator('.pub-ssh-guide').isVisible()).toBe(true);
  expect(await page.locator('#pub-ssh-command-0').inputValue()).toContain('ssh-keygen');
  await screenshot('fingerprint-desktop');
  await page.locator('#pub-ssh-trust').check(); await page.locator('#publish-next').click();
  await page.waitForSelector('#pub-ssh-command-1');
  expect(await page.locator('.pub-ssh-guide').isVisible()).toBe(true);
  await page.locator('.pub-ssh-command-field button').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await page.locator('#pub-ssh-command-1').inputValue());
  await page.setViewportSize({ width: 390, height: 844 }); await screenshot('installer-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The console action is outside this browser fixture. The separate real SSH walkthrough executes this exact copied script.
  installed = true;
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-ssh-stage="permissions"]');
  await screenshot('permissions-mobile');
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-ssh-stage="setup"]');
  const target = rt.publish.store.targetsOf(projectId)[0]!;
  expect((target.configuration as { ssh: { policy: { operations: Record<string, string> } } }).ssh.policy.operations).toMatchObject({ 'db.delete': 'ask', 'db.write': 'ask', 'app.remove': 'ask', 'db.drop': 'deny' });
  await page.locator('#publish-next').click();
  await page.getByRole('button', { name: 'Beállítás alkalmazása és tovább', exact: true }).click();
  await page.getByRole('button', { name: 'Új beállítási terv készítése', exact: true }).waitFor({ timeout: 20_000 });
  await screenshot('failed-setup-mobile');
  await page.getByRole('button', { name: 'Új beállítási terv készítése', exact: true }).click();
  await page.getByRole('button', { name: 'Beállítás alkalmazása és tovább', exact: true }).click();
  await page.waitForSelector('[data-ssh-stage="ready"]', { timeout: 20_000 });
  expect(attempts).toBe(2);
  await page.reload(); await page.waitForSelector('[data-ssh-stage="ready"]');
  await page.setViewportSize({ width: 1440, height: 1000 }); await screenshot('ready-desktop');
  await page.locator('#publish-next').click();
  await page.locator('label[for="publish-option-0"]').waitFor();
  expect(await page.locator('body').innerText()).not.toContain('vercel.app');
  await page.locator('label[for="publish-option-0"]').click(); await page.locator('#publish-next').click();
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).waitFor();
  await screenshot('review-desktop');
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).click();
  await expect.poll(() => rt.publish.store.targetsOf(projectId)[0]?.state, { timeout: 20_000 }).toBe('ready');
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('succeeded');
  await page.waitForTimeout(1800); await screenshot('published-desktop');
  expect(operations).toContain('release.upload'); expect(operations).toContain('release.prepare'); expect(operations).toContain('app.publish'); expect(operations).toContain('app.verify');
  expect(errors).toEqual([]);
  expect((await fetch(appUrl)).headers.get('X-Orqestria-Release')).toBe(activeRelease);
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ actualHttpAndBuiltUi: true, sshTransport: 'fixture', fullWizard: true, setupRetries: attempts, copiedCommand: true, reloadAuthenticated: true, mobileOverflow: false, publishedVerified: true, errors }, null, 2));
});
