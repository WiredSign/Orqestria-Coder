/** Real HTTP, packaged UI and publish engine; DigitalOcean/OAuth/Docker are disposable fixtures. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../../server/src/auth.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { git, gitText } from '../../server/src/git.ts';
import { detectProduction } from '../../server/src/publish/analysis/detect.ts';
import { DoApiError } from '../../server/src/publish/digitalOcean/client.ts';
import type { DoApi, DoGrant, DoImageBuilder, DoOAuthService } from '../../server/src/publish/digitalOcean/types.ts';
import type { Json } from '../../server/src/publish/types.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/digitalocean-wizard-journey');
const DIGEST = `sha256:${'a'.repeat(64)}`;
let dir: string, rt: Runtime, server: Server, browser: Browser, origin: string;
let managed = false, docker = true, price = 5, loseCreate = true, loginCount = 0;
let grant: (id: string, grant: DoGrant) => Promise<void>;
let registry: Record<string, unknown> | null = null;
const contexts: BrowserContext[] = [], errors: string[] = [];
const projects: Record<string, string> = {};
const apps = new Map<string, Record<string, unknown>>();
const tags = new Map<string, string>();
const calls: Array<{ method: string; path: string; body?: unknown }> = [];
const results: Record<string, unknown> = { actualHttpBuiltUiAndEngine: true, digitalOceanOAuthAndDocker: 'fixtures', noPaidResourcesCreated: true };
const screenshot = async (page: Page, name: string) => {
  await page.evaluate(() => { document.scrollingElement?.scrollTo(0, 0); for (const el of document.querySelectorAll<HTMLElement>('main')) el.scrollTop = 0; });
  await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: true });
};
async function open(projectId: string, mobile = false): Promise<Page> {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce' }); contexts.push(context);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin === 'https://cloud.digitalocean.com' && url.pathname === '/v1/oauth/authorize') return route.fulfill({ contentType: 'text/html', body: '<title>DigitalOcean authorization fixture</title><h1>Disposable provider sign-in fixture</h1>' });
    return route.abort();
  });
  await context.addInitScript(id => { localStorage.setItem('orqestria.project', id); localStorage.setItem('orqestria.locale', 'hu'); }, projectId);
  const page = await context.newPage(); page.setDefaultTimeout(15_000); page.setDefaultNavigationTimeout(15_000); page.on('pageerror', error => errors.push(error.message));
  const pairing = await fetch(`${origin}/api/owner-session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loadOrCreateToken(rt.config.tokenPath)}` }, body: '{}' });
  expect(pairing.status).toBe(200); const owner = await pairing.json() as { path: string };
  await page.goto(`${origin}${owner.path}#/publish/setup/test`);
  await page.locator('#publish-next').click(); await page.getByText('Igen, van tárhelyem', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.getByText('Fiók egy tárhelyszolgáltatónál', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.getByText('DigitalOcean App Platform', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.waitForSelector('[data-do-stage="account"]'); return page;
}
beforeAll(async () => {
  dir = scratchDir(); mkdirSync(OUTPUT, { recursive: true });
  const api: DoApi = { async request<T>(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
    calls.push({ method, path, body }); if (token !== 'fixture-token') throw new DoApiError(401);
    const spec = (body as { spec?: Record<string, unknown> } | undefined)?.spec;
    let result: unknown;
    if (path === '/v2/account') result = { account: { uuid: 'owner', team: { uuid: 'team', name: 'Fixture team' }, email: 'fixture@example.test', status: 'active' } };
    else if (path === '/v2/apps/regions') result = { regions: [{ slug: 'fra', label: 'Frankfurt' }] };
    else if (path === '/v2/apps/tiers/instance_sizes') result = { instance_sizes: [{ slug: 'apps-s-1vcpu-0.5gb', name: 'Small', usd_per_month: '5', memory_bytes: 512 * 1024 * 1024 }] };
    else if (path === '/v2/registries/options') result = { options: { available_regions: ['fra1'], subscription_tiers: [{ slug: 'starter', monthly_price_in_cents: 0, eligible: true }] } };
    else if (path === '/v2/apps/propose') result = { app_cost: price, app_name_available: true, spec };
    else if (path === '/v2/registries/subscription') result = { subscription: { tier: { slug: 'starter' } } };
    else if (path === '/v2/registries' && method === 'GET') result = { registries: registry ? [registry] : [] };
    else if (path === '/v2/registries' && method === 'POST') { registry = { ...(body as Record<string, unknown>), subscription: { tier: { slug: 'starter' } } }; result = { registry }; }
    else if (/^\/v2\/registries\/[^/]+\/docker-credentials/.test(path)) result = { auths: { 'registry.digitalocean.com': { auth: Buffer.from('fixture-token:fixture-token').toString('base64') } } };
    else if (/^\/v2\/registries\/[^/]+\/repositories\/orqestria\/tags/.test(path)) result = { tags: [...tags].map(([tag, manifest_digest]) => ({ tag, manifest_digest })), links: {} };
    else if (/^\/v2\/registries\/[^/]+$/.test(path)) { if (!registry) throw new DoApiError(404); result = { registry }; }
    else if (path.startsWith('/v2/apps?')) result = { apps: [...apps.values()], links: {} };
    else if (path === '/v2/apps' && method === 'POST') {
      const id = `app-${apps.size + 1}`;
      const app = { id, spec, live_url: `https://${String(spec!.name)}.ondigitalocean.app`, active_deployment: { id: `deploy-${id}`, phase: 'ACTIVE', spec }, pending_deployment: null };
      apps.set(id, structuredClone(app)); result = { app };
      if (loseCreate) { loseCreate = false; throw new DoApiError(undefined, true); }
    } else if (/^\/v2\/apps\/[^/]+\/deployments\//.test(path)) result = { deployment: apps.get(path.split('/')[3]!)?.active_deployment };
    else if (/^\/v2\/apps\/[^/]+$/.test(path)) result = { app: apps.get(path.split('/')[3]!) };
    else throw new Error(`Unexpected fixture operation: ${method} ${path}`);
    return structuredClone(result) as T;
  } };
  const images: DoImageBuilder = { available: async () => docker, build: async input => {
    expect(readFileSync(join(input.source, 'index.html'), 'utf8')).toContain('Approved fixture website'); return { imageId: `sha256:${'b'.repeat(64)}` };
  }, push: async input => { tags.set(input.tag.split(':').at(-1)!, DIGEST); } };
  const oauth: DoOAuthService = { start: async (_id, callback) => { grant = callback; loginCount++; return { id: `login-${loginCount}`, url: `https://cloud.digitalocean.com/v1/oauth/authorize?fixture=${loginCount}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }; },
    refresh: async () => ({ accessToken: 'fixture-token' }), cancel: () => {}, close: () => {} };
  rt = makeRuntime(dir, {}, { publishDoApi: api, publishDoImages: images, publishDoOAuth: oauth, publishDoFetch: async url => {
    expect(String(url)).toMatch(/^https:\/\/orqestria-[a-z0-9]+\.ondigitalocean\.app\/$/); return new Response('<h1>Approved fixture website</h1>', { status: 200 });
  }, enableManagedSsh: async () => { if (managed) return false; managed = true; writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n'); rotateOwnerToken(rt.config.tokenPath); return true; } });
  for (const name of ['oauth', 'token']) {
    const repo = await makeRepo(dir, `do-${name}`); writeFileSync(join(repo, 'index.html'), '<!doctype html><html><title>Fixture</title><h1>Approved fixture website</h1></html>');
    await git(repo, ['add', 'index.html']); await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Approved static fixture']);
    const project = await rt.projects.register({ repoPath: repo, name: `DigitalOcean ${name} journey` }, 'owner'); projects[name] = project.id;
    const sha = await gitText(repo, ['rev-parse', 'HEAD']); const analysis = detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'Approved static fixture', date: new Date().toISOString() });
    rt.publish.store.saveAnalysis({ projectId: project.id, commitSha: sha, state: 'done', result: analysis as unknown as Json });
  }
  server = createHttpServer(rt, { token: loadOrCreateToken(rt.config.tokenPath), uiDir: resolve('../ui/dist') }); await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
});
afterAll(async () => {
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, errors }, null, 2));
  await Promise.all(contexts.map(context => context.close())); await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir);
});
afterEach(async test => {
  if (test.task.result?.state !== 'fail') return;
  const page = contexts.at(-1)?.pages().find(page => page.url().startsWith(origin));
  if (page && !page.isClosed()) { await screenshot(page, 'failure'); writeFileSync(join(OUTPUT, 'failure.txt'), `${page.url()}\n${await page.locator('body').innerText()}`); }
});

it('connects by OAuth, resumes, reviews the quote, and reconciles a lost app-create response without duplicate creation', async () => {
  const page = await open(projects.oauth!); await screenshot(page, 'account-desktop');
  const popupReady = page.waitForEvent('popup'); await page.locator('#publish-next').click(); const popup = await popupReady;
  await popup.waitForURL('https://cloud.digitalocean.com/v1/oauth/authorize**');
  await page.getByText('Fejezd be a bejelentkezést a DigitalOcean lapján. Ez az oldal automatikusan továbblép.', { exact: true }).waitFor();
  // The provider's OAuth acceptance is simulated at its boundary; no real account is connected.
  await grant(`login-${loginCount}`, { accessToken: 'fixture-token' });
  await page.waitForSelector('[data-do-stage="resources"]'); await screenshot(page, 'resources-desktop');
  await page.locator('#publish-later').click(); await page.waitForURL('**/#/publish'); await page.getByRole('button', { name: 'Beállítás folytatása', exact: true }).click();
  await page.waitForSelector('[data-do-stage="permissions"]');
  expect(await page.locator('.pub-do-quote').innerText()).toContain('A konténertárhely-előfizetés teljes díja');
  for (const op of ['publish', 'createResources', 'databaseChanges', 'rollback']) expect(await page.locator(`#pub-do-${op}`).inputValue()).toBe('ask');
  await screenshot(page, 'price-permissions-desktop'); await page.locator('#publish-next').click(); await page.waitForSelector('[data-do-stage="ready"]');
  await page.locator('#publish-next').click(); await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).waitFor(); await screenshot(page, 'review-desktop');
  expect(calls.filter(call => call.method === 'POST' && call.path !== '/v2/apps/propose')).toHaveLength(0);
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).click();
  const target = rt.publish.store.targetsOf(projects.oauth!)[0]!;
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('needs_decision');
  await page.getByRole('button', { name: 'Ellenőrizd újra', exact: true }).waitFor(); await screenshot(page, 'lost-response-recovery-desktop');
  await page.getByRole('button', { name: 'Ellenőrizd újra', exact: true }).click();
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('succeeded');
  await page.locator('.pub-run__head').getByText('Közzétéve', { exact: true }).waitFor(); await screenshot(page, 'published-desktop');
  expect(calls.filter(call => call.method === 'POST' && call.path === '/v2/apps')).toHaveLength(1);
  expect(calls.some(call => call.method === 'DELETE')).toBe(false); expect(errors).toEqual([]);
  Object.assign(results, { oauthOwnerReloadAndPolling: true, savedAndResumed: true, costsBeforePaidEffects: true, lostCreateRecovered: true, exactlyOneAppCreate: true, desktopPublished: true });
});

it('recovers a token and Docker on mobile, reviews a changed price and publishes using existing storage', async () => {
  docker = false; const page = await open(projects.token!, true);
  await page.getByText('Másik lehetőség: API-token használata', { exact: true }).click(); await page.locator('#pub-do-token').fill('incorrect-token');
  await page.getByRole('button', { name: 'Token mentése és csatlakozás', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'DigitalOcean' }).waitFor(); expect(await page.locator('#pub-do-token').inputValue()).toBe('');
  await page.locator('#pub-do-token').fill('fixture-token'); await page.getByRole('button', { name: 'Token mentése és csatlakozás', exact: true }).click();
  await page.getByText('Indítsd el a Dockert ezen a gépen', { exact: true }).waitFor(); await screenshot(page, 'docker-recovery-mobile');
  docker = true; await page.locator('#publish-next').click(); await page.getByText('Tárhely részleteinek módosítása', { exact: true }).waitFor();
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-do-stage="permissions"]'); price = 8;
  await page.locator('#publish-next').click(); await page.getByText('Megváltozott a becsült díj. A folytatás előtt nézd át az új összeget.', { exact: true }).waitFor();
  await screenshot(page, 'price-change-mobile'); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-do-stage="ready"]'); await page.locator('#publish-next').click();
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).click();
  const target = rt.publish.store.targetsOf(projects.token!)[0]!;
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('succeeded');
  await page.locator('.pub-run__head').getByText('Közzétéve', { exact: true }).waitFor(); await screenshot(page, 'published-mobile');
  expect(calls.filter(call => call.method === 'POST' && call.path === '/v2/registries')).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
  Object.assign(results, { tokenRecovery: true, dockerRecovery: true, changedPriceReviewed: true, existingRegistryReused: true, mobilePublished: true, mobileOverflow: false });
});
