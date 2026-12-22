/** Local-only native browser/MCP proof. Keeps its scratch Chrome profile; no model or cloud calls. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { ChromeDriver, type ChromeContext } from '../packages/server/src/browser/chrome.ts';
import { handleBrowserMcp, type BrowserMcpDeps, type BrowserRunContext } from '../packages/server/src/browser/mcpServer.ts';
import { BrowserSession } from '../packages/server/src/browser/session.ts';

mkdirSync(resolve('.scratch'), { recursive: true });
const scratch = mkdtempSync(resolve('.scratch/native-browser-proof-'));
const driver = new ChromeDriver({
  home: scratch,
  launch: async (profile, options) => await chromium.launchPersistentContext(profile, { ...options, headless: true }) as unknown as ChromeContext,
});
assert.ok(driver.available(), 'This verification requires an installed Chrome');
const server = createServer((req, res) => {
  if (req.url?.startsWith('/broken')) { res.writeHead(503).end('fixture unavailable'); return; }
  if (req.url === '/drop') { req.socket.destroy(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'test=fixture-cookie' }).end(`<!doctype html><title>Native browser diagnostics</title><h1>Diagnostics fixture</h1>
  <script>
    console.error('fixture-console-error');
    console.log('Bearer fixture-sensitive-token');
    fetch('/broken?token=fixture-query-secret');
    fetch('/drop').catch(() => {});
    setTimeout(() => { throw new Error('fixture-uncaught-exception'); }, 0);
    // A page cannot forge the measurements read in the isolated diagnostics world.
    performance.getEntriesByType = () => [{ responseStart: 999999, domContentLoadedEventEnd: 999999, loadEventEnd: 999999 }];
  </script>`);
});
const sessions = new Map<string, BrowserSession>();
const ctx: BrowserRunContext = { key: 'verify', projectId: 'fixture', agentId: 'fixture', agentName: 'Test', mode: 'read_only', owner: { type: 'work_item', workItemId: 'fixture' }, init: { agentName: 'Test', portrait: null, waitingLabel: 'Waiting' } };
const deps: BrowserMcpDeps = {
  sessionFor(context) {
    let session = sessions.get(context.key);
    if (!session) { session = new BrowserSession({ driver, init: context.init }); sessions.set(context.key, session); }
    return session;
  },
  waitForUser: async () => 'done',
  secretValue: () => { throw new Error('No secrets in this fixture'); },
};
let id = 0;
async function call(name: string, args: Record<string, unknown>, context = ctx) {
  const reply = await handleBrowserMcp(deps, context, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
  return reply!.result as { isError?: boolean; structuredContent?: Record<string, unknown> };
}

try {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const opened = await call('browser_open', { url });
  assert.ok(!opened.isError && opened.structuredContent?.tab, JSON.stringify(opened));
  const tab = opened.structuredContent.tab;
  let network: Awaited<ReturnType<typeof call>> | undefined;
  let performance: Awaited<ReturnType<typeof call>> | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    network = await call('browser_network', { tab });
    performance = await call('browser_performance', { tab });
    const text = JSON.stringify(network);
    const paint = performance.structuredContent?.paints as { firstContentfulPaintMs?: number | null } | undefined;
    if (text.includes('"status":503') && text.includes('"state":"failed"') && paint?.firstContentfulPaintMs != null) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const consoleResult = await call('browser_console', { tab });
  assert.ok(!consoleResult.isError && !network?.isError && !performance?.isError);
  const text = JSON.stringify({ consoleResult, network, performance });
  assert.ok(text.includes('fixture-console-error') && text.includes('fixture-uncaught-exception'));
  assert.ok(text.includes('"status":503') && text.includes('"state":"failed"'));
  assert.ok(!/fixture-sensitive-token|fixture-query-secret|fixture-cookie/.test(text));
  const measured = performance!.structuredContent!;
  const navigation = measured.navigation as { ttfbMs: number; loadMs: number };
  assert.ok(navigation.ttfbMs >= 0 && navigation.loadMs >= navigation.ttfbMs && navigation.loadMs < 999999);
  assert.ok((measured.paints as { firstContentfulPaintMs: number | null }).firstContentfulPaintMs != null);
  for (const tool of ['browser_console', 'browser_network', 'browser_performance']) {
    assert.equal((await call(tool, { tab }, { ...ctx, key: 'other-run' })).isError, true);
  }
  const report = { result: 'passed', console: consoleResult.structuredContent, network: network!.structuredContent, performance: measured, foreignRunRejected: true, profilePreserved: driver.profileDir() };
  writeFileSync(join(scratch, 'verification.json'), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ result: 'passed', report: join(scratch, 'verification.json') }) + '\n');
} finally {
  await driver.close();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}
