/** Local HTTPS, virtual WebAuthn and actual packaged UI. Supply the runtime folder and optionally CHROMIUM_PATH. Run from the repository root. */
import { chromium } from 'playwright-core';
import { PhoneAccess } from '../packages/server/src/remote/phone/access.ts';
import { makeCert } from '../packages/server/test/remote/phone/helpers.ts';
import { EventStore } from '../packages/server/src/events.ts';
import { createServer } from 'node:net';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { X509Certificate, createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { makeRuntime, makeRepo } from '../packages/server/test/helpers.ts';
import { createHttpServer } from '../packages/server/src/http.ts';

assert.ok(process.argv[2], 'Pass the packaged runtime directory with phone/ and ui/');
mkdirSync('.scratch', { recursive: true });
const dir = mkdtempSync(resolve('.scratch/browser-team-'));
console.log(dir);
const rt = makeRuntime(dir, {}, { backend: undefined });
const token = 'local-qa-' + crypto.randomUUID();
const app = createHttpServer(rt, { token, uiDir: resolve(process.argv[2] + '/ui') });
app.listen(0, '127.0.0.1');
await once(app, 'listening');
const db = rt.db,
  host = 'abcdefgh12345678.remote.example.test';
const { cert, key } = makeCert([host], [], 200);
const spki = createHash('sha256')
  .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const srv = createServer((s) => r.gateway.acceptSocket(s));
srv.listen(0, '127.0.0.1');
await once(srv, 'listening');
for (const id of ['books', 'lab'])
  db.prepare(
    "INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at) VALUES (?,?,?,'main','2026','2026')",
  ).run(id, id, await makeRepo(dir, id));
const r = new PhoneAccess({
  file: dir + '/phone.json',
  db: () => db,
  now: () => new Date(),
  team: {
    events: new EventStore(db),
    owner: () => 'Host',
    createTask: (projectId, text, actor) =>
      rt.workItems.create({ projectId, type: 'task', title: text, description: text, source: 'user' }, actor).id,
  },
  hostClient: {
    register: async () => ({ hostname: host, relayToken: 'unused' }),
    check: async () => 'qa-host',
    release: async () => {},
  },
  obtain: async () => ({ certPem: cert, keyPem: key, accountKeyPem: 'qa', notAfter: '2099-01-01T00:00:00Z' }),
  tunnel: () => ({ state: () => 'connected', stop: async () => {} }),
  upstream: () => rt.remote.localUpstream(),
  phoneUiDir: () => resolve(process.argv[2] + '/phone'),
  uiDir: () => resolve(process.argv[2] + '/ui'),
  apps: () => [],
  env: { ORQESTRIA_PHONE_PORT: String(srv.address().port) },
});
// Keep the runtime and owner HTTP routes, replacing the phone service with a loopback test instance.
rt.phone = r;
const owner = async (method, path, body) => {
  const response = await fetch('http://127.0.0.1:' + app.address().port + '/api/phone' + (path ? '/' + path : ''), {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, path);
  return response.json();
};
let current, browser;
try {
  await owner('PUT', '', { enabled: true });
  for (let i = 0; i < 80 && r.status().state === 'preparing'; i++) await delay(50);
  assert.equal(r.status().state, 'ready');
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: [
      '--host-resolver-rules=MAP ' + host + ' 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--no-proxy-server',
      '--ignore-certificate-errors-spki-list=' + spki,
    ],
  });

  async function pair(name, width = 390) {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width, height: 844 } });
    const p = await context.newPage();
    current = p;
    p.setDefaultTimeout(7500);
    p.on('pageerror', (e) => console.log(e.message));
    p.on('response', (x) => {
      if (x.status() >= 400) console.log(x.status(), new URL(x.url()).pathname);
    });
    const c = await context.newCDPSession(p);
    await c.send('WebAuthn.enable');
    await c.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const inv = name
      ? await owner('POST', 'team', { name, projectIds: ['books'] })
      : await owner('POST', 'pairings', {});
    await p.goto(inv.url);
    for (let i = 0; i < 80 && r.pairing(inv.id).state !== 'claimed'; i++) await delay(60);
    const pairing = 'pairings/' + encodeURIComponent(inv.id);
    const { comparisonCode } = await owner('GET', pairing);
    assert.ok(comparisonCode);
    assert.ok((await p.locator('body').innerText()).replace(/\D/g, '').includes(comparisonCode));
    await owner('POST', pairing + '/decision', { accept: true, comparisonCode });
    await p.locator('#phone-gate button').first().click();
    const login = p.waitForResponse((resp) => new URL(resp.url()).pathname === '/remote/login');
    await p.locator('[data-login]').click();
    assert.equal((await login).status(), 200);
    // Desktop login navigates immediately, so Chromium may discard the login response body.
    if (!name && width >= 1000) await p.waitForURL('**/app/?surface=desktop');
    await p.waitForFunction(() => !!sessionStorage.getItem('orqestria.phoneSession'));
    const check = await p.evaluate(async () => {
      const token = sessionStorage.getItem('orqestria.phoneSession');
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
      const shared = await fetch('/remote/workspace', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'read', projectId: 'books' }),
      });
      const { name, actor } = await shared.json();
      const list = await fetch('/api/projects', { headers });
      return { name, actor, status: list.status, visible: (await list.text()).includes('books') };
    });
    assert.equal(check.name, name || 'Host');
    assert.equal(check.actor === 'owner', !name);
    assert.equal(check.status, name ? 403 : 200);
    assert.equal(check.visible, !name);
    if (name) {
      await p.locator('.team-compose textarea').waitFor();
      assert.equal(await p.locator('select option').count(), 1);
      assert.equal(await p.locator('select').inputValue(), 'books');
      assert.ok((await p.locator('body').innerText()).includes(name));
    }
    console.log('connected', name || 'personal', width);
    return p;
  }
  r.workspace('owner', { action: 'message', projectId: 'books', text: 'Book review' });
  r.workspace('owner', { action: 'message', projectId: 'lab', text: 'PRIVATE LAB' });
  await pair(null, 390);
  await pair(null, 1240);
  assert.equal(r.devices().length, 2);
  assert.equal(r.teamMembers().length, 0);
  const pages = [];
  for (const [i, n] of ['Dana', 'Ari', 'Kai', 'Lea'].entries()) pages.push(await pair(n, i % 2 ? 1240 : 390));
  const [a, b] = pages;
  async function submit(p, text, index) {
    current = p;
    await p.locator('textarea').fill(text);
    await p.locator('.team-compose button').nth(index).click();
    await p.getByText(text, { exact: true }).waitFor();
  }
  await submit(a, 'Check the totals', 0);
  await submit(b, 'Reviewing', 1);
  for (const p of [a, b]) {
    current = p;
    await p.locator('.team-actions button').first().click();
    await p
      .getByText(/Approved/)
      .first()
      .waitFor();
  }
  await a.getByText('Reviewing', { exact: true }).waitFor();
  await a.getByText(/Approved.*Ari/).waitFor();
  await delay(450);
  assert.equal(r.teamMembers().length, 4);
  const audit = r.workspace('owner', { action: 'read', projectId: 'books' }).entries;
  assert.deepEqual(
    audit.map((x) => x.name),
    ['Host', 'Dana', 'Ari', 'Dana', 'Ari'],
  );
  assert.deepEqual(
    audit.slice(-2).map((x) => x.action),
    ['approve', 'approve'],
  );
  for (const [i, p] of pages.entries()) {
    assert.ok(!(await p.locator('body').innerText()).includes('PRIVATE LAB'));
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await p.screenshot({ path: dir + '/team-' + i + '.png' });
  }
  const queued = await owner('POST', 'workspace', { action: 'queue', projectId: 'books', requestId: audit[1].id });
  const task = rt.workItems.get(queued.entries.at(-1).workItemId);
  assert.equal(task.title, 'Check the totals');
  assert.equal(task.projectId, 'books');
  assert.equal(queued.entries.at(-1).actor, 'owner');
  await owner('DELETE', 'team/' + encodeURIComponent(audit[1].actor));
  await a.locator('.team-feed').waitFor({ state: 'detached' });
  assert.ok(!(await a.locator('body').innerText()).includes('Book review'));
  assert.ok((await b.locator('body').innerText()).includes('Reviewing'));
  writeFileSync(dir + '/audit.json', JSON.stringify(queued.entries));
  await owner('PUT', '', { enabled: false });
  assert.equal(r.teamAvailable, false);
  const local = await browser.newPage({ locale: 'en-US', acceptDownloads: true });
  current = local;
  local.setDefaultTimeout(15000);
  await local.goto('http://127.0.0.1:' + app.address().port + '/app/#/remote');
  await local.locator('.rm-phone-card select').selectOption('books');
  const [download] = await Promise.all([
    local.waitForEvent('download'),
    local.getByRole('button', { name: 'Export Team history (JSON)' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'team-books.json');
  const file = dir + '/team-books.json';
  await download.saveAs(file);
  const history = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(history.projectId, 'books');
  assert.deepEqual(history.entries, queued.entries.map((entry) => ({ ...entry, workspace: 'qa-host' })));
  assert.equal(r.status().enabled, false);
  console.log(
    'PASS',
    audit.map((x) => x.name + ':' + x.action),
  );
} catch (e) {
  console.error((await current?.locator('body').innerText())?.slice(0, 320), e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  srv.close();
  await r.close();
  app.close();
  rt.close();
}
