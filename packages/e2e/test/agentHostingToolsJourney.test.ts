/** Real HTTP, live run-scoped broker and packaged UI. No provider, model or MCP installation runs. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { loadOrCreateToken } from '../../server/src/auth.ts';
import { createHttpServer } from '../../server/src/http.ts';
import { git, gitText } from '../../server/src/git.ts';
import { detectProduction } from '../../server/src/publish/analysis/detect.ts';
import type { PublishRunAccess } from '../../server/src/publish/agent.ts';
import type { Json } from '../../server/src/publish/types.ts';
import type { Runtime } from '../../server/src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../server/test/helpers.ts';

const OUTPUT = resolve('report/agent-hosting-tools-journey');
let dir: string, rt: Runtime, server: Server, browser: Browser, origin: string, projectId: string, agentId: string;
let conversationId: string, workItemId: string, setupId: string, mcpId: string;
const contexts: BrowserContext[] = [], errors: string[] = [];
const results: Record<string, unknown> = { actualHttpBuiltUiAndRunScopedBroker: true, providerAndModelCalls: 0, installedExternalTools: 0 };
let mcpExecutions = 0;
const screenshot = async (page: Page, name: string) => {
  await page.screenshot({ path: join(OUTPUT, `${name}.png`), fullPage: false });
};
const post = async (path: string, token: string, body: unknown) => fetch(`${origin}${path}`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
async function open(hash: string, mobile = false): Promise<Page> {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, locale: 'hu-HU', reducedMotion: 'reduce' }); contexts.push(context);
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(id => { localStorage.setItem('orqestria.project', id); localStorage.setItem('orqestria.locale', 'hu'); }, projectId);
  const page = await context.newPage(); page.setDefaultTimeout(15_000); page.setDefaultNavigationTimeout(15_000); page.on('pageerror', error => errors.push(error.message));
  const response = await post('/api/owner-session', loadOrCreateToken(rt.config.tokenPath), {}); expect(response.status).toBe(200);
  const session = await response.json() as { path: string }; await page.goto(`${origin}${session.path}${hash}`); return page;
}
beforeAll(async () => {
  dir = scratchDir(); mkdirSync(OUTPUT, { recursive: true });
  rt = makeRuntime(dir, {}, { mcpRun: async () => { mcpExecutions++; throw new Error('The browser fixture does not install external tools'); } });
  const repo = await makeRepo(dir); writeFileSync(join(repo, 'index.html'), '<!doctype html><title>Hosting fixture</title><h1>Approved static site</h1>');
  await git(repo, ['add', 'index.html']); await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Approved website']);
  projectId = (await rt.projects.register({ repoPath: repo, name: 'Tárhelyes eszközök próbája' }, 'user')).id;
  const sha = await gitText(repo, ['rev-parse', 'HEAD']);
  rt.publish.store.saveAnalysis({ projectId, commitSha: sha, state: 'done', result: detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'Approved website', date: new Date().toISOString() }) as unknown as Json });
  const agent = rt.agents.create({ name: 'Leo', role: 'Hosting specialist', provider: 'antigravity' }, 'user'); agentId = agent.id;
  workItemId = rt.workItems.create({ projectId, type: 'task', title: 'Tárhely beállítása', preferredLeadAgentId: agentId }, 'user').id;
  rt.workItems.update(workItemId, { allocation: { mode: 'manual', leadAgentId: agentId } }, 'user');
  server = createHttpServer(rt, { token: loadOrCreateToken(rt.config.tokenPath), uiDir: resolve('../ui/dist') });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  conversationId = randomUUID(); const userMessageId = randomUUID(), messageId = randomUUID(), at = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(conversationId, projectId, agentId, 'Segíts csatlakoztatni a tárhelyet', 'user', at, at);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at,completed_at) VALUES (?,?,'user','user','Készítsd elő a tárhelyet.','done',?,?)").run(userMessageId, conversationId, at, at);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES (?,?,'assistant',?,?,'running','antigravity',?)").run(messageId, conversationId, agent.name, agentId, at);
  rt.events.append({ projectId, type: 'chat.message_posted', payload: { conversationId, userMessageId, messageId, agentId }, actor: 'user' });
  const access: PublishRunAccess = rt.publish.hostingAgent.runAccess(agent, projectId, repo, { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, publish: { kind: 'chat', conversationId, userMessageId, messageId, signal: new AbortController().signal } })!;
  expect(access).not.toBeNull();
  const token = Object.values(access.codex.env!)[0]!;
  const proposed = await post('/api/mcp/publish', token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_publish_setup', arguments: { provider: 'sftp', environment: 'test', settings: { protocol: 'ftp', host: 'files.example.com', port: 21, username: 'website', auth: 'password' } } } });
  expect(proposed.status).toBe(200); expect(JSON.stringify(await proposed.json())).not.toContain('isError');
  setupId = String(rt.events.matching(projectId, 'publish.setup_requested', 'agentId', agentId).at(-1)!.payload.id);
  const external = await post('/api/mcp/publish', token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'propose_mcp_connection', arguments: { name: 'hosting-tools', url: 'https://tools.example.com/mcp' } } });
  expect(external.status).toBe(200); expect(JSON.stringify(await external.json())).not.toContain('isError');
  mcpId = String(rt.events.matching(projectId, 'publish.mcp_connection_requested', 'agentId', agentId).at(-1)!.payload.id);
  rt.db.prepare("UPDATE chat_messages SET status='done',content=?,completed_at=? WHERE id=?").run(`Előkészítettem a csatlakozást. [Nézd át a tárhely beállítását](#/publish/requests/${setupId}).`, at, messageId); access.release();
  rt.workItems.update(workItemId, { description: `A csatlakozás adatait előkészítettem. [Nézd át az eszközkapcsolatot](#/publish/mcp-requests/${mcpId}).` }, 'user');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
});
afterAll(async () => {
  writeFileSync(join(OUTPUT, 'results.json'), JSON.stringify({ ...results, mcpExecutions, errors }, null, 2));
  await Promise.all(contexts.map(context => context.close())); await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir);
});
afterEach(async test => {
  if (test.task.result?.state !== 'fail') return;
  const page = contexts.at(-1)?.pages().at(-1); if (!page) return;
  await screenshot(page, 'failure'); writeFileSync(join(OUTPUT, 'failure.txt'), `${page.url()}\n${await page.locator('body').innerText()}`);
});

it('shows chat tools and follows the exact hosting request through explicit FTP consent into the owner wizard', async () => {
  const page = await open(`#/hub/chat/${conversationId}`);
  await page.locator('.hub-tool__btn').filter({ hasText: /^Eszközök$/ }).click();
  const tools = page.locator('dialog.agent-tools'); await tools.getByText('Még nincs csatlakoztatott tárhely. Az ügynök segíthet előkészíteni a beállítást.', { exact: true }).waitFor();
  expect(await tools.locator('select').inputValue()).toBe(agentId);
  for (const name of ['Vercel', 'DigitalOcean App Platform', 'Saját szerver']) expect(await tools.innerText()).toContain(name);
  await screenshot(page, 'chat-tools-desktop'); await tools.getByRole('button', { name: 'Bezárás', exact: true }).click();
  const link = page.locator(`a[href="#/publish/requests/${setupId}"]`); await link.waitFor(); expect(await link.getAttribute('target')).toBeNull(); await link.click();
  await page.getByRole('heading', { name: 'Nézd át a tárhely beállítását', exact: true }).waitFor();
  expect(rt.publish.store.targetsOf(projectId)).toHaveLength(0);
  const apply = page.getByRole('button', { name: 'Beállítások alkalmazása', exact: true }); expect(await apply.isDisabled()).toBe(true);
  await screenshot(page, 'hosting-request-desktop'); await page.locator('.pub-agent-request input[type="checkbox"]').check(); await apply.click();
  await page.getByText('Beállítások alkalmazva', { exact: true }).waitFor(); expect(rt.publish.store.targetsOf(projectId)).toHaveLength(1);
  await page.getByRole('button', { name: 'Beállítás folytatása', exact: true }).click(); await page.waitForURL('**/#/publish/setup/test');
  await page.locator('#publish-q-title').waitFor(); await page.locator('#publish-next').click();
  await page.waitForSelector('[data-file-stage="access"], #pub-files-password'); await screenshot(page, 'owner-wizard-desktop');
  expect(rt.publish.setupRequests.get(projectId, setupId).status).toBe('applied'); expect(mcpExecutions).toBe(0);
  Object.assign(results, { chatInventory: true, exactChatReviewLink: true, plainFtpOwnerConsent: true, resumedOwnerWizard: true });
});

it('shows task tools on mobile and prefills the Antigravity installer without installing or granting access', async () => {
  const page = await open(`#/board/item/${workItemId}`, true);
  const task = page.locator('dialog.task-modal'); await task.waitFor(); await task.getByRole('button', { name: 'Eszközök', exact: true }).click();
  const tools = page.locator('dialog.agent-tools'); await tools.getByText('Csatlakoztatott eszközök', { exact: true }).waitFor(); expect(await tools.locator('select').inputValue()).toBe(agentId);
  await screenshot(page, 'task-tools-mobile'); expect(await tools.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await tools.getByRole('button', { name: 'Bezárás', exact: true }).click(); await task.locator(`a[href="#/publish/mcp-requests/${mcpId}"]`).click();
  await page.getByRole('heading', { name: 'Nézd át az eszköz csatlakoztatását', exact: true }).waitFor();
  expect(await task.count()).toBe(1); expect(await task.isVisible()).toBe(false);
  await screenshot(page, 'mcp-request-mobile'); await page.getByRole('button', { name: 'Telepítés áttekintése', exact: true }).click();
  const installer = page.locator('dialog.int-mcpi'); await installer.waitFor();
  expect(await installer.locator('[data-field="name"]').inputValue()).toBe('hosting-tools');
  expect(await installer.locator('[data-field="url"]').inputValue()).toBe('https://tools.example.com/mcp');
  expect(await installer.locator('input.int-mcpi__cli[value="antigravity"]').isChecked()).toBe(true);
  expect(await installer.locator('input.int-mcpi__cli[value="codex"]').isChecked()).toBe(false);
  await expect.poll(() => installer.getByRole('button', { name: 'Telepítés', exact: true }).isDisabled()).toBe(false);
  expect(await installer.locator('.int-mcpi__line code').innerText()).toContain('hosting-tools');
  await screenshot(page, 'mcp-installer-mobile'); expect(await installer.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(mcpExecutions).toBe(0); expect(errors).toEqual([]);
  Object.assign(results, { taskInventory: true, exactTaskReviewLink: true, ownerInstallerPrefilled: true, antigravityPreselected: true, mobileOverflow: false });
});
