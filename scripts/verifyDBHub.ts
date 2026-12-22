/** Real DBHub + SQLite + HTTP proof. Creates and preserves an isolated database; never uses a person's database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { loadOrCreateToken } from '../packages/server/src/auth.ts';
import { createHttpServer } from '../packages/server/src/http.ts';
import { makeRepo, makeRuntime } from '../packages/server/test/helpers.ts';
import { roadmapTaskFingerprint } from '../packages/server/src/roadmap/agentMcp.ts';

mkdirSync(resolve('.scratch'), { recursive: true });
const dir = mkdtempSync(resolve('.scratch/dbhub-proof-'));
const rt = makeRuntime(dir);
const repo = await makeRepo(dir);
const project = await rt.projects.register({ repoPath: repo, name: 'DBHub isolated verification' }, 'test');
const file = join(repo, 'database.sqlite');
const database = new DatabaseSync(file);
database.exec('CREATE TABLE fixture_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL); CREATE INDEX fixture_label_idx ON fixture_items(label)');
const insert = database.prepare('INSERT INTO fixture_items(id,label) VALUES (?,?)');
for (let i = 1; i <= 250; i++) insert.run(i, `fixture-${i}`);
database.close();
const owner = loadOrCreateToken(rt.config.tokenPath);
const server = createHttpServer(rt, { token: owner, defaultHome: join(dir, 'not-default'), uiDir: resolve('packages/ui/dist') });
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
try {
  const path = `/api/projects/${project.id}/integrations/dbhub`;
  const api = async (method: string, suffix = '', body?: unknown) => {
    const response = await fetch(base + path + suffix, { method, headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(response.status, 200); return response.json();
  };
  assert.equal((await api('GET')).enabled, true);
  assert.equal((await api('GET')).configured, false);
  const agent = rt.agents.create({ name: 'DBHub verification', role: 'Developer', provider: 'codex', preferredModel: null, fallbackModels: [] } as never, 'test');
  const item = rt.workItems.create({ projectId: project.id, title: 'Create the local development database', type: 'task' }, 'test');
  const runId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]','active',?,?,?)`).run(runId, project.id, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,'implementation',1,'executing',?,?,?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at)
    VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)`).run(randomUUID(), project.id, runId, attemptId, agent.id, `${attemptId}:lead`, stamp);
  const scope = { mode: 'workspace_write' as const, owner: { type: 'work_item' as const, workItemId: item.id },
    publish: { kind: 'task' as const, runId, attemptId, role: 'lead' as const, taskFingerprint: roadmapTaskFingerprint(item), signal: new AbortController().signal } };
  const access = rt.dbhub.runAccess(agent, project.id, repo, scope)!;
  const token = Object.values(access.codex.env!)[0]!;
  let id = 0;
  const rpc = async (name: string, args: object, bearer = token) => {
    const response = await fetch(base + '/api/mcp/dbhub', { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await rpc('execute_sql', { sql: 'SELECT 1' }, owner)).status, 401);
  const initial = await rpc('get_connection', {});
  assert.equal(initial.body.result.structuredContent.configured, false);
  assert.equal(initial.body.result.structuredContent.canConfigure, true);
  const setup = await rpc('configure_connection', { connection: { type: 'sqlite', path: 'database.sqlite' } });
  assert.equal(setup.status, 200); assert.ok(!setup.body.result.isError, JSON.stringify(setup.body));
  const checked = setup.body.result.structuredContent;
  assert.equal(checked.check, 'passed'); assert.equal((await api('GET')).check, 'passed');
  assert.equal((await rpc('test_connection', {})).body.result.structuredContent.check, 'passed');
  const schema = await rpc('search_objects', { object_type: 'table' });
  assert.ok(!schema.body.result.isError && JSON.stringify(schema.body).includes('fixture_items'), JSON.stringify(schema));
  const indexes = await rpc('search_objects', { object_type: 'index', schema: 'main', table: 'fixture_items' });
  assert.ok(!indexes.body.result.isError && JSON.stringify(indexes.body).includes('fixture_label_idx'), JSON.stringify(indexes));
  const rows = await rpc('execute_sql', { sql: 'SELECT * FROM fixture_items ORDER BY id' });
  assert.ok(!rows.body.result.isError, JSON.stringify(rows));
  assert.ok(JSON.stringify(rows.body).includes('fixture-200') && !JSON.stringify(rows.body).includes('fixture-201'));
  // Only our newly created fixture is targeted. No destructive SQL is used, even as a negative test.
  for (const sql of ["INSERT INTO fixture_items VALUES (999, 'must-not-be-written')", 'PRAGMA query_only = OFF', "ATTACH DATABASE ':memory:' AS other_database"]) {
    assert.equal((await rpc('execute_sql', { sql })).body.result.isError, true);
  }
  const read = new DatabaseSync(file, { readOnly: true });
  assert.equal(read.prepare('SELECT COUNT(*) AS count FROM fixture_items').get()!.count, 250); read.close();
  await api('POST', '', { enabled: false });
  assert.equal((await rpc('execute_sql', { sql: 'SELECT 1' })).status, 401);
  await api('POST', '', { enabled: true });
  assert.equal((await rpc('execute_sql', { sql: 'SELECT 1' })).status, 401); // Re-enabling never resurrects a token.
  access.release();

  browser = await chromium.launchPersistentContext(join(dir, 'chrome-profile'), { channel: 'chrome', headless: true, viewport: { width: 1440, height: 1000 } });
  const page = await browser.newPage();
  await page.goto(base + '/app/#/integrations');
  await page.getByRole('article', { name: 'DBHub', exact: true }).waitFor();
  await page.getByRole('article', { name: 'DBHub', exact: true }).getByRole('link').click();
  await page.locator('#int-dbhub-dsn').waitFor();
  assert.equal(await page.locator('#int-dbhub-dsn').inputValue(), '');
  const toggle = page.getByRole('switch', { name: /DBHub/ });
  assert.equal(await toggle.isChecked(), true);
  await toggle.uncheck();
  await page.waitForFunction(() => !document.querySelector<HTMLInputElement>('[role="switch"]')?.disabled);
  assert.equal((await api('GET')).enabled, false);
  await toggle.check();
  await page.waitForFunction(() => !document.querySelector<HTMLInputElement>('[role="switch"]')?.disabled);
  assert.equal((await api('GET')).enabled, true);
  await page.screenshot({ path: join(dir, 'desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(dir, 'mobile.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  for (const [locale, label] of [['en', 'Database connection (DSN)'], ['hu', 'Adatbázis-kapcsolat (DSN)'], ['de', 'Datenbankverbindung (DSN)']]) {
    await page.evaluate(value => localStorage.setItem('orqestria.locale', value!), locale);
    await page.setViewportSize(locale === 'en' ? { width: 1440, height: 1000 } : { width: 390, height: 844 });
    await page.reload();
    await page.getByLabel(label!, { exact: true }).waitFor();
    // The app's startup veil can cover an already rendered form. Wait for actual interactability.
    await page.getByLabel(label!, { exact: true }).click({ trial: true });
    await page.locator('#cai-splash').waitFor({ state: 'hidden' });
    assert.equal(await page.getByLabel(label!, { exact: true }).inputValue(), '');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: join(dir, `${locale}.png`), fullPage: true });
  }
  const report = { result: 'passed', package: '@bytebase/dbhub@1.5.0', agentConfiguredOverMcp: true, sameRunQueriedAfterSetup: true, connection: checked.check, schemaRead: true, indexRead: true, rowLimit: 200, writesRefused: true, databaseRowsUnchanged: 250, ownerTokenRefused: true, disabledTokenRevoked: true, uiTogglePersisted: true, locales: ['en', 'hu', 'de'], mobileNoOverflow: true, fixturePreserved: dir };
  writeFileSync(join(dir, 'verification.json'), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ result: 'passed', report: join(dir, 'verification.json') }) + '\n');
} finally {
  await browser?.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); rt.close();
}
