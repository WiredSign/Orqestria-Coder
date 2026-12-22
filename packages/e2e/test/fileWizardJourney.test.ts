/** Actual HTTP + packaged UI; remote file transport is a bounded disposable in-memory fixture. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, posix, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../../server/src/auth.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { git, gitText } from '../../server/src/git.ts';
import { detectProduction } from '../../server/src/publish/analysis/detect.ts';
import { FileTransportError } from '../../server/src/publish/fileHosting/transport.ts';
import type { FileEntry, FileSession, FileTransport } from '../../server/src/publish/fileHosting/types.ts';
import type { Json } from '../../server/src/publish/types.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/file-wizard-journey');
const FINGERPRINT = `SHA256:${'a'.repeat(43)}`;
let dir: string, rt: Runtime, owner: Server, published: Server, browser: Browser;
let origin: string, appOrigin: string, managed = false, keyInstalled = false;
const projects: Record<string, string> = {};
const contexts: BrowserContext[] = [];
const errors: string[] = [];
const operations: Array<{ user: string; protocol: string; operation: string; path: string }> = [];
const remotes = new Map<string, Map<string, Buffer>>();
const directories = new Map<string, Set<string>>();
const results: Record<string, unknown> = { actualHttpAndBuiltUi: true, remoteFileTransport: 'fixture', noExternalHostingChanged: true };
const listen = async (server: Server) => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const screenshot = async (page: Page, name: string) => {
  await page.evaluate(() => { document.scrollingElement?.scrollTo(0, 0); for (const el of document.querySelectorAll<HTMLElement>('main, .main-content, #main-content')) el.scrollTop = 0; });
  await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: true });
};
async function open(projectId: string, mobile = false): Promise<Page> {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  contexts.push(context);
  await context.route('**/*', route => [origin, appOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await context.addInitScript(id => { localStorage.setItem('orqestria.project', id); localStorage.setItem('orqestria.locale', 'hu'); }, projectId);
  const page = await context.newPage(); page.setDefaultTimeout(15_000); page.setDefaultNavigationTimeout(15_000); page.on('pageerror', error => errors.push(error.message));
  const pairing = await fetch(`${origin}/api/owner-session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loadOrCreateToken(rt.config.tokenPath)}` }, body: '{}' });
  expect(pairing.status).toBe(200); const grant = await pairing.json() as { path: string };
  await page.goto(`${origin}${grant.path}#/publish/setup/test`);
  await page.locator('#publish-next').click();
  await page.getByText('Igen, van tárhelyem', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.getByText('Fájltárhely (FTP vagy SFTP)', { exact: true }).click(); await page.locator('#publish-next').click();
  await page.waitForSelector('#pub-files-host'); return page;
}

beforeAll(async () => {
  dir = scratchDir(); mkdirSync(OUTPUT, { recursive: true });
  for (const user of ['sftp', 'ftp']) {
    remotes.set(user, new Map([['/public_html/index.html', Buffer.from('<h1>Previous website</h1>')], ['/public_html/unrelated.txt', Buffer.from('Keep this unrelated file')]]));
    directories.set(user, new Set(['/', '/public_html', '/www']));
  }
  published = createServer((req, res) => {
    const parts = new URL(req.url!, 'http://fixture.local').pathname.split('/').filter(Boolean);
    const user = parts.shift() ?? ''; const path = `/public_html/${parts.join('/') || 'index.html'}`;
    const value = remotes.get(user)?.get(path);
    res.writeHead(value ? 200 : 404, { 'Content-Type': path.endsWith('.html') ? 'text/html' : 'text/plain', 'Cache-Control': 'no-store' }).end(value ?? 'Missing fixture file');
  });
  appOrigin = await listen(published);
  const transport: FileTransport = {
    probeFingerprint: async () => FINGERPRINT,
    withSession: async (connection, credentials, work) => {
      if (connection.protocol === 'sftp' && (!keyInstalled || !credentials.privateKey)) throw new FileTransportError('authentication');
      if (connection.protocol !== 'sftp' && credentials.password !== 'right-password') throw new FileTransportError('authentication');
      const files = remotes.get(connection.username)!; const dirs = directories.get(connection.username)!;
      if (!dirs?.has(connection.root)) throw new FileTransportError('folder_missing');
      const path = (name: string) => posix.join(connection.root, name);
      const record = (operation: string, name: string) => operations.push({ user: connection.username, protocol: connection.protocol, operation, path: name });
      const session: FileSession = {
        list: async name => {
          const folder = path(name); if (!dirs.has(folder)) throw new FileTransportError('folder_missing');
          return [...dirs].filter(item => item !== folder && posix.dirname(item) === folder).map(item => ({ name: posix.basename(item), type: 'directory', size: 0 } as FileEntry));
        },
        stat: async name => files.has(path(name)) ? { type: 'file', size: files.get(path(name))!.length } : dirs.has(path(name)) ? { type: 'directory', size: 0 } : null,
        read: async (name, limit) => { const content = files.get(path(name)); if (!content || content.length > limit) throw new FileTransportError('invalid_response'); return Buffer.from(content); },
        mkdir: async name => { record('mkdir', name); dirs.add(path(name)); },
        write: async (name, content) => { record('write', name); files.set(path(name), Buffer.from(content)); },
        rename: async (from, to) => { const content = files.get(path(from)); if (!content) throw new FileTransportError('folder_missing'); record('rename', to); files.set(path(to), content); files.delete(path(from)); },
        remove: async name => { record('remove', name); files.delete(path(name)); },
      };
      return work(session);
    },
  };
  rt = makeRuntime(dir, {}, { publishFileTransport: transport, enableManagedSsh: async () => {
    if (managed) return false; managed = true;
    writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n'); rotateOwnerToken(rt.config.tokenPath); return true;
  } });
  for (const user of ['sftp', 'ftp']) {
    const repo = await makeRepo(dir, `site-${user}`);
    writeFileSync(join(repo, 'index.html'), `<!doctype html><html lang="hu"><title>File hosting fixture</title><h1>Published ${user} website</h1></html>`);
    await git(repo, ['add', 'index.html']); await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Static browser fixture']);
    const project = await rt.projects.register({ repoPath: repo, name: `${user.toUpperCase()} wizard journey` }, 'owner'); projects[user] = project.id;
    const sha = await gitText(repo, ['rev-parse', 'HEAD']);
    const analysis = detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'Static browser fixture', date: new Date().toISOString() });
    rt.publish.store.saveAnalysis({ projectId: project.id, commitSha: sha, state: 'done', result: analysis as unknown as Json });
  }
  owner = createHttpServer(rt, { token: loadOrCreateToken(rt.config.tokenPath), uiDir: resolve('../ui/dist') }); origin = await listen(owner);
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
});
afterAll(async () => {
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, errors }, null, 2));
  await Promise.all(contexts.map(context => context.close())); await browser?.close();
  for (const server of [owner, published]) if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir);
});
afterEach(async (test) => {
  if (test.task.result?.state !== 'fail') return;
  const page = contexts.at(-1)?.pages().at(-1);
  if (page && !page.isClosed()) {
    await screenshot(page, 'failure');
    writeFileSync(join(OUTPUT, 'failure.txt'), `${page.url()}\n${await page.locator('body').innerText()}`);
  }
});

it('connects SFTP with a generated key, corrects the folder address, resumes and publishes on desktop/mobile', async () => {
  const page = await open(projects.sftp!);
  await page.locator('#pub-files-host').fill('files.fixture.invalid'); await page.locator('#pub-files-user').fill('sftp');
  await page.getByText('További kapcsolódási beállítások', { exact: true }).click(); await page.locator('#pub-files-auth').selectOption('key');
  await screenshot(page, 'sftp-server-desktop');
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="access"]'); await page.locator('#publish-next').click();
  await page.waitForSelector('#pub-files-trust');
  expect(await page.locator('.pub-files-key-guide').isVisible()).toBe(true);
  const publicKey = await page.locator('.pub-copy__value').first().inputValue(); expect(publicKey).toMatch(/^ssh-ed25519 /);
  await page.locator('.pub-copy__button').first().click(); expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(publicKey);
  expect(await page.locator('#publish-next').isDisabled()).toBe(true); await screenshot(page, 'sftp-key-desktop');
  // Provider panel authorization is represented by this fixture flag, never a claimed browser action.
  keyInstalled = true;
  await page.locator('#pub-files-trust').check(); await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="folder"]');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '/public_html', exact: true }).click(); await page.locator('#pub-files-url').fill(`${appOrigin}/wrong/`);
  await page.locator('#publish-next').click();
  await page.getByText('Ez a cím még nem a kiválasztott mappát mutatja. Ellenőrizd a weboldal címét és a webes mappát a tárhely kezelőfelületén.', { exact: true }).waitFor();
  await screenshot(page, 'folder-recovery-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#pub-files-url').fill(`${appOrigin}/sftp/`); await page.locator('#publish-later').click();
  await page.waitForURL('**/#/publish');
  await page.getByRole('button', { name: 'Beállítás folytatása', exact: true }).click();
  await page.waitForSelector('[data-file-stage="permissions"]');
  await screenshot(page, 'resumed-permissions-mobile');
  for (const permission of ['publish', 'overwrite', 'rollback']) expect(await page.locator(`#pub-files-${permission}`).inputValue()).toBe('ask');
  await screenshot(page, 'permissions-mobile'); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="ready"]');
  await page.reload(); await page.waitForSelector('[data-file-stage="ready"]');
  await page.setViewportSize({ width: 1440, height: 1000 }); await screenshot(page, 'ready-desktop');
  expect(await page.locator('.cai-app').count()).toBe(1);
  expect(await page.locator('#cai-sidebar').count()).toBe(1);
  expect(await page.locator('.cai-topbar').count()).toBe(1);
  expect(await page.locator('iframe').count()).toBe(0);
  await page.screenshot({ path: join(OUTPUT, 'ready-desktop-viewport.png'), fullPage: false });
  await page.locator('#publish-next').click();
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).waitFor(); await screenshot(page, 'review-desktop');
  expect(await page.locator('body').innerText()).not.toMatch(/files\.(build|release)|files_(partial|public)/);
  expect(await page.locator('body').innerText()).toContain('sftp @ files.fixture.invalid');
  expect(await page.locator('.pub-plan .pub-mark--free').count()).toBe(0);
  await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).click();
  const target = rt.publish.store.targetsOf(projects.sftp!)[0]!;
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('succeeded');
  await page.locator('.pub-run__head').getByText('Közzétéve', { exact: true }).waitFor();
  expect(await page.locator('.pub-run__https').getAttribute('data-tone')).toBe('warn');
  expect(await page.locator('.pub-run__https').innerText()).toContain('Még nincs ellenőrzött HTTPS-kapcsolat');
  expect(await page.locator(`.pub-run__summary a[href="${appOrigin}/sftp/"]`).count()).toBe(1);
  const live = await fetch(`${appOrigin}/sftp/`); expect(await live.text()).toContain('Published sftp website');
  expect(remotes.get('sftp')!.get('/public_html/unrelated.txt')?.toString()).toBe('Keep this unrelated file');
  expect([...remotes.get('sftp')!.keys()].some(path => path.includes('orqestria-check-'))).toBe(false);
  expect(operations.filter(operation => operation.operation === 'remove').every(operation => /^\.?orqestria-check-/.test(operation.path))).toBe(true);
  await screenshot(page, 'published-desktop'); expect(errors).toEqual([]);
  Object.assign(results, { sftpFullWizard: true, generatedPublicKeyCopied: true, ownerReloadAuthenticated: true, invalidAddressRecovered: true, savedAndResumed: true, mobileOverflow: false, sftpPublicationVerified: true, unrelatedFilesPreserved: true, singleApplicationShellAfterReload: true });
});

it('requires plain FTP consent, recovers credentials and folder, then publishes without changing protocol', async () => {
  const page = await open(projects.ftp!, true);
  await page.locator('#pub-files-host').fill('ftp.fixture.invalid'); await page.locator('#pub-files-user').fill('ftp'); await page.locator('#pub-files-protocol').selectOption('ftp');
  expect(await page.locator('#pub-files-port').inputValue()).toBe('21'); expect(await page.locator('#publish-next').isDisabled()).toBe(true);
  await screenshot(page, 'ftp-consent-mobile'); await page.locator('#pub-files-plain').check(); await page.locator('#publish-next').click();
  await page.locator('#pub-files-password').fill('wrong-password'); await page.locator('#publish-next').click();
  await page.getByText('A tárhely nem fogadta el ezeket a belépési adatokat. Ellenőrizd a felhasználónevet és a jelszót vagy az SSH-kulcsot.', { exact: true }).waitFor();
  expect(await page.locator('#pub-files-password').inputValue()).toBe(''); await screenshot(page, 'ftp-auth-recovery-mobile');
  await page.getByRole('button', { name: 'Kapcsolódási adatok módosítása', exact: true }).click(); expect(await page.locator('#pub-files-protocol').inputValue()).toBe('ftp');
  expect(await page.locator('#pub-files-plain').isChecked()).toBe(true); await page.locator('#publish-next').click();
  await page.locator('#pub-files-password').fill('right-password'); await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="folder"]');
  await page.locator('#pub-files-root').fill('/missing'); await page.locator('#pub-files-url').fill(`${appOrigin}/ftp/`); await page.locator('#publish-next').click();
  await page.getByText('Ez a webes mappa nem található. Válassz egy meglévő mappát.', { exact: true }).waitFor();
  await page.getByRole('button', { name: '/public_html', exact: true }).click(); await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="permissions"]');
  await page.locator('#publish-next').click(); await page.waitForSelector('[data-file-stage="ready"]'); await screenshot(page, 'ftp-ready-mobile');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const target = rt.publish.store.targetsOf(projects.ftp!)[0]!;
  expect((target.configuration as { files: { connection: { protocol: string; allowPlainFtp: boolean } } }).files.connection).toMatchObject({ protocol: 'ftp', allowPlainFtp: true });
  await page.locator('#publish-next').click(); await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).waitFor();
  expect(await page.locator('body').innerText()).toContain('ftp @ ftp.fixture.invalid');
  expect(await page.locator('.pub-plan .pub-mark--free').count()).toBe(0);
  await screenshot(page, 'ftp-review-mobile'); await page.getByRole('button', { name: 'Közzététel a tesztkörnyezetben', exact: true }).click();
  await expect.poll(() => rt.publish.store.latestRun(target.id, ['publish'])?.state, { timeout: 20_000 }).toBe('succeeded');
  await page.locator('.pub-run__head').getByText('Közzétéve', { exact: true }).waitFor();
  expect(await page.locator('.pub-run__https').getAttribute('data-tone')).toBe('warn');
  expect(await page.locator('.pub-run__https').innerText()).toContain('Még nincs ellenőrzött HTTPS-kapcsolat');
  expect(await page.locator(`.pub-run__summary a[href="${appOrigin}/ftp/"]`).count()).toBe(1);
  expect(await (await fetch(`${appOrigin}/ftp/`)).text()).toContain('Published ftp website');
  expect(remotes.get('ftp')!.get('/public_html/unrelated.txt')?.toString()).toBe('Keep this unrelated file');
  await screenshot(page, 'ftp-published-mobile');
  expect(errors).toEqual([]); Object.assign(results, { ftpExplicitConsent: true, ftpAuthenticationRecovered: true, ftpFolderRecovered: true, ftpPublicationVerified: true, noProtocolDowngrade: true });
});
