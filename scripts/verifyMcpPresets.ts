/** Real UI/runtime check with fake CLI boundaries. Retains its SQLite fixture. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { adapters, type ProviderId, type McpServerInfo } from '@orqestria/providers';
import { createRuntime, createHttpServer, ProviderHealthService, ScriptedBackend } from '../packages/server/src/index.ts';

const evidence = resolve('.scratch/mcp-presets-verification');
mkdirSync(evidence, { recursive: true });
const fixture = resolve('.scratch', `mcp-presets-${randomUUID().slice(0, 8)}`);
const repo = join(fixture, 'game');
mkdirSync(repo, { recursive: true });
writeFileSync(join(repo, 'README.md'), '# MCP verification fixture\n');
for (const args of [['init', '-q', '-b', 'main'], ['add', 'README.md'], ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']]) execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
const listed: Record<ProviderId, McpServerInfo[]> = { 'claude-code': [], codex: [], antigravity: [] };
const runs: Array<{ binary: string; args: string[] }> = [];
const providers = new ProviderHealthService({ cwd: fixture,
  probeFn: async adapter => ({ provider: adapter.id, installed: true, version: 'fixture', auth: { state: 'logged_in', source: 'test' } }),
  listModelsFn: async adapter => ({ provider: adapter.id, models: [...adapter.knownModels], source: 'fallback' }),
});
const rt = createRuntime({ home: join(fixture, 'home'), worktreeRoot: join(fixture, 'worktrees'), port: 0 }, {
  backend: new ScriptedBackend(), providers, skillHomeDir: join(fixture, 'skills'), mcpHome: join(fixture, 'mcp-home'),
  mcpList: async adapter => ({ provider: adapter.id, servers: listed[adapter.id], skipped: 0, checkedAt: new Date().toISOString() }),
  mcpRun: async (binary, args) => {
    runs.push({ binary, args });
    const provider = (Object.keys(adapters) as ProviderId[]).find(id => adapters[id].binary === binary)!;
    assert.equal(args[1], 'add');
    const name = provider === 'claude-code' ? args[6]! : args[2]!;
    const endpoint = provider === 'claude-code' ? args[7]! : provider === 'codex' ? args[args.indexOf('--url') + 1]! : args[3]!;
    listed[provider].push({ name, kind: 'own', transport: 'http', host: new URL(endpoint).host, status: 'connected' });
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
  },
});
const project = await rt.projects.register({ repoPath: repo, name: 'Unity integration check' }, 'test');
rt.agents.create({ name: 'Max', role: 'Unity developer', provider: 'codex' }, 'test');
const token = randomUUID();
const server = createHttpServer(rt, { token, uiDir: resolve('packages/ui/dist') });
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
await context.addInitScript(() => {
  if (!localStorage.getItem('orqestria.locale')) localStorage.setItem('orqestria.locale', 'en');
});
const page = await context.newPage();
const app = { rt, token, url, projectId: project.id, browser, context, page, cli: { runs } };
const openPage = async () => {
  await page.goto(`${url}/?load=${Date.now()}#/integrations`);
  await page.waitForSelector('.int-mcpi-tile__open');
};
try {
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`${app.url}${path}`, { method, headers: { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const view = await api(`/api/projects/${app.projectId}/mcp/presets`);
  assert.equal(view.status, 200);
  assert.equal(view.body.unity.status, 'not_unity');
  assert.equal(view.body.presets.length, 7);
  const github = view.body.presets.find((item: { id: string }) => item.id === 'github');
  assert(github);
  assert.equal((await api('/api/projects/missing/mcp/presets')).status, 404);
  assert.equal((await api(`/api/projects/${app.projectId}/mcp/unity-check`, 'POST')).body.status, 'unavailable');
  assert.equal((await fetch(`${app.url}/api/projects/${app.projectId}/mcp/presets`)).status, 401);
  const supabasePath = `/api/projects/${app.projectId}/mcp/supabase-preset`;
  const supabaseUrl = 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdebugging%2Cdocs';
  assert.equal((await api(supabasePath, 'POST', { projectRef: 'bad' })).status, 400);
  assert.equal((await api(supabasePath, 'POST', { projectRef: 'abcdefghijklmnopqrst' })).body.url, supabaseUrl);
  assert.equal((await api('/api/projects/missing/mcp/supabase-preset', 'POST', { projectRef: 'abcdefghijklmnopqrst' })).status, 404);
  assert.equal((await fetch(`${app.url}${supabasePath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectRef: 'abcdefghijklmnopqrst' }) })).status, 401);

  // Add metadata to this newly created fixture only. No Unity process is launched by the test.
  mkdirSync(join(repo, 'ProjectSettings')); mkdirSync(join(repo, 'Packages'));
  writeFileSync(join(repo, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: 2022.3.1f1\n');
  writeFileSync(join(repo, 'Packages/manifest.json'), '{"dependencies":{}}\n');
  const unsupported = await api(`/api/projects/${app.projectId}/mcp/presets`);
  assert.equal(unsupported.body.unity.status, 'unsupported');
  assert.equal(unsupported.body.presets.find((item: { id: string }) => item.id === 'unity').spec, null);

  await openPage();
  await app.page.locator('.int-mcpi-tile__open').click();
  assert.equal(await app.page.locator('dialog.int-mcpi h2').innerText(), 'Add an MCP server');
  const select = app.page.locator('.int-mcpi__preset-select');
  await select.selectOption('unity');
  await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
  assert.equal(await app.page.locator('.int-mcpi__actions .cai-button--dark').isDisabled(), true);
  assert.match(await app.page.locator('.int-mcpi__preset-details').innerText(), /2022.3.1f1/);
  assert.equal(app.cli.runs.length, 0);
  await app.page.screenshot({ path: join(evidence, 'unity-desktop-en.png') });

  await select.selectOption('github');
  await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
  assert.equal(await app.page.locator('.int-mcpi__actions .cai-button--dark').isDisabled(), github.spec === null);
  assert.match(await app.page.locator('.int-mcpi__preset-details').innerText(), /separate from Orqestria’s repository connection/);
  assert.equal(await app.page.locator('.int-mcpi__preset-details a').getAttribute('href'), 'https://github.com/github/github-mcp-server/releases/tag/v2.0.3');
  if (github.spec === null) assert.match(await app.page.locator('.int-mcpi__preset-details').innerText(), /github-mcp-server was not found/);
  else assert.equal(await app.page.locator('[data-field="command"]').inputValue(), 'github-mcp-server');
  assert.equal(app.cli.runs.length, 0);
  await app.page.screenshot({ path: join(evidence, 'github-desktop-en.png') });

  await select.selectOption('figma');
  await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
  assert.equal(await app.page.locator('[data-field="url"]').inputValue(), 'https://mcp.figma.com/mcp');
  assert.equal(await app.page.locator('.int-mcpi__cli[value="antigravity"]').isDisabled(), true);
  assert.equal(app.cli.runs.length, 0);
  await app.page.locator('.int-mcpi__actions .cai-button--dark').click();
  await app.page.waitForSelector('.int-mcpi__finish');
  assert.equal(app.cli.runs.length, 2);
  assert(app.cli.runs.every(call => call.args.includes('https://mcp.figma.com/mcp')));
  await app.page.locator('.int-mcpi__finish').last().click();
  await app.page.waitForURL(url => url.hash === '#/integrations/mcp-codex');
  await app.page.waitForSelector('.int-mcp__table');
  assert.match(await app.page.locator('.int-mcp__table').innerText(), /figma/);

  await page.goto(`${url}/?load=${Date.now()}#/publish`);
  await page.waitForSelector('[data-supabase-connect]');
  await page.waitForSelector('#cai-splash', { state: 'detached' });
  await page.screenshot({ path: join(evidence, 'supabase-publish-desktop-en.png') });
  await page.locator('[data-supabase-connect]').click();
  await page.waitForSelector('.int-mcpi__supabase-ref');
  assert.equal(await page.locator('.int-mcpi__preset-select').inputValue(), 'supabase');
  assert.equal(await page.locator('.int-mcpi__actions .cai-button--dark').isDisabled(), true);
  await page.locator('.int-mcpi__supabase-ref').fill('bad');
  await page.locator('.int-mcpi__supabase-prepare').click();
  await page.locator('dialog [role="alert"]').filter({ hasText: '20 lowercase letters' }).waitFor();
  assert.equal(await page.locator('.int-mcpi__actions .cai-button--dark').isDisabled(), true);
  await page.locator('.int-mcpi__supabase-ref').fill('abcdefghijklmnopqrst');
  await page.locator('.int-mcpi__supabase-prepare').click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-field="url"]')?.value.includes('project_ref=abcdefghijklmnopqrst'));
  await page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
  assert.equal(await page.locator('[data-field="url"]').inputValue(), supabaseUrl);
  assert.equal(app.cli.runs.length, 2);
  await page.screenshot({ path: join(evidence, 'supabase-ready-desktop-en.png') });
  await page.locator('.int-mcpi__actions .cai-button--dark').click();
  await page.waitForSelector('.int-mcpi__finish');
  assert.equal(app.cli.runs.length, 4);
  assert(app.cli.runs.slice(2).every(call => call.args.includes(supabaseUrl)));
  assert.equal(rt.publish.store.targetsOf(project.id).length, 0);
  await page.locator('.int-mcpi__finish').last().click();
  await page.waitForURL(url => url.hash === '#/integrations/mcp-codex');
  await page.locator('.int-mcp__table').filter({ hasText: 'supabase-abcdefghijklmnopqrst' }).waitFor();

  for (const locale of ['hu', 'de']) {
    await app.page.evaluate(locale => localStorage.setItem('orqestria.locale', locale), locale);
    await app.page.setViewportSize({ width: 390, height: 844 });
    await openPage();
    await app.page.locator('.int-mcpi-tile__open').click();
    assert.equal(await app.page.locator('dialog.int-mcpi h2').innerText(), locale === 'hu' ? 'MCP-szerver hozzáadása' : 'Einen MCP-Server hinzufügen');
    await app.page.locator('.int-mcpi__preset-select').selectOption('unity-coplay');
    await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
    assert.equal(await app.page.locator('[data-field="url"]').inputValue(), 'http://localhost:8080/mcp');
    const geometry = await app.page.locator('dialog.int-mcpi').evaluate(el => ({ width: el.clientWidth, content: el.scrollWidth }));
    assert(geometry.content <= geometry.width + 1, `Dialog overflow: ${locale}`);
    await app.page.screenshot({ path: join(evidence, `coplay-mobile-${locale}.png`) });
    await app.page.locator('.int-mcpi__preset-select').selectOption('github');
    await app.page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
    assert.equal(await app.page.locator('.int-mcpi__actions .cai-button--dark').isDisabled(), github.spec === null);
    assert((await app.page.locator('.int-mcpi__preset-details').innerText()).includes(locale === 'hu'
      ? 'Ez külön bejelentkezés az Orqestria repókapcsolatától.'
      : 'Diese Anmeldung ist von Orqestrias Repository-Verbindung getrennt.'));
    const githubGeometry = await app.page.locator('dialog.int-mcpi').evaluate(el => ({ width: el.clientWidth, content: el.scrollWidth }));
    assert(githubGeometry.content <= githubGeometry.width + 1, `GitHub dialog overflow: ${locale}`);
    assert.equal(app.cli.runs.length, 4);
    await app.page.screenshot({ path: join(evidence, `github-mobile-${locale}.png`) });
    await app.page.locator('.int-mcpi__actions button').first().click();
    await page.goto(`${url}/?load=${Date.now()}#/publish`);
    await page.locator('[data-supabase-connect]').click();
    await page.waitForSelector('.int-mcpi__supabase-ref');
    await page.locator('.int-mcpi__supabase-ref').fill('abcdefghijklmnopqrst');
    await page.locator('.int-mcpi__supabase-prepare').click();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-field="url"]')?.value.includes('project_ref=abcdefghijklmnopqrst'));
    await page.waitForSelector('.int-mcpi__preview[aria-busy="false"]');
    assert.equal(await page.locator('[data-field="url"]').inputValue(), supabaseUrl);
    const supabaseGeometry = await page.locator('dialog.int-mcpi').evaluate(el => ({ width: el.clientWidth, content: el.scrollWidth }));
    assert(supabaseGeometry.content <= supabaseGeometry.width + 1, `Supabase dialog overflow: ${locale}`);
    await page.screenshot({ path: join(evidence, `supabase-mobile-${locale}.png`) });
    await page.locator('.int-mcpi__actions button').first().click();
  }
  console.log(JSON.stringify({ result: 'passed', evidence, fixtureHome: app.rt.config.home, providerExecution: 'fake', unityExecution: 'not run', githubExecution: 'not run', supabaseExecution: 'not run', githubBinary: github.spec === null ? 'missing' : 'found' }));
} finally {
  await app.browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  app.rt.close();
}
process.exit(0);
