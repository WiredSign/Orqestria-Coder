/** Real layout/CSP regression: happy-dom cannot enforce styles or measure the SVG. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext, type CDPSession } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChromeDriver, type ChromeContext } from '../src/browser/chrome.ts';
import { findChrome } from '../src/preview.ts';

const executable = findChrome();
const enabled = process.env.ORQESTRIA_E2E_CHROME === '1' && executable !== null;
type Node = { nodeId: number; attributes?: string[]; children?: Node[]; shadowRoots?: Node[] };
function byClass(node: Node, name: string): Node | undefined {
  const attrs = node.attributes ?? [];
  if (attrs[attrs.indexOf('class') + 1] === name) return node;
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const found = byClass(child, name);
    if (found) return found;
  }
  return undefined;
}
async function box(cdp: CDPSession, name: string) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const node = byClass(root, name);
  expect(node, name).toBeDefined();
  return (await cdp.send('DOM.getBoxModel', { nodeId: node!.nodeId })).model;
}

// One red pixel.
const RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
/** The colour the face shows, read from the element itself; null while it shows no picture. */
async function facePixel(cdp: CDPSession): Promise<number[] | null> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const node = byClass(root, 'face');
  if (!node) return null;
  const { object } = await cdp.send('DOM.resolveNode', { nodeId: node.nodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId!, returnByValue: true, functionDeclaration: `function () {
    const c = document.createElement('canvas').getContext('2d');
    try { c.drawImage(this, 0, 0); } catch { return null; }
    return [...c.getImageData(0, 0, 1, 1).data];
  }` });
  return result.value ?? null;
}

describe.skipIf(!enabled)('browser presence layout on pages with different CSPs', () => {
  let server: Server;
  let url: string;
  let dir: string;
  let driver: ChromeDriver;
  let context: BrowserContext;

  beforeAll(async () => {
    const scratch = resolve('../../.scratch/browser-overlay');
    mkdirSync(scratch, { recursive: true });
    dir = mkdtempSync(join(scratch, 'csp-'));
    server = createServer((req, res) => {
      const policy = req.url === '/strict' ? "style-src 'none'; script-src 'none'"
        : req.url === '/nonce' ? "style-src 'nonce-fixture'; script-src 'none'; require-trusted-types-for 'script'"
        : req.url === '/self-only' ? "default-src 'self'" : '';
      res.writeHead(200, { 'Content-Type': 'text/html', ...(policy ? { 'Content-Security-Policy': policy } : {}) });
      res.end(`<!doctype html><title>Inventory fixture</title>
        <style nonce="fixture">svg { width: 90vw !important; height: 90vh !important; } body { font-size: 40px; }</style>
        <h1>Inventory</h1><label>Received <input type="checkbox"></label>`);
    });
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    driver = new ChromeDriver({ home: dir, launch: async (profile, options) => {
      context = await chromium.launchPersistentContext(profile, { ...options, headless: true, viewport: { width: 1000, height: 700 } });
      return context as unknown as ChromeContext;
    } });
  });
  afterAll(async () => {
    await driver?.close();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    // Keep the isolated profile and screenshots as evidence; never touch a user's browser data.
  });

  it.each(['/plain', '/strict', '/nonce'])('keeps the cursor compact and clicks usable on %s', async (path) => {
    const tab = await driver.open(url + path, { agentName: 'Inventory tester', portrait: null, waitingLabel: 'Waiting' });
    const page = context.pages().find((candidate) => candidate.url() === url + path)!;
    const cdp = await context.newCDPSession(page);
    try {
      for (let visit = 0; visit < 2; visit++) {
        if (visit) await tab.goto(url + path);
        await tab.overlay({ kind: 'move', x: 180, y: 120 });
        // The command's timer can finish before Chrome presents the final animation frame.
        // Wait for rendered geometry, including after navigation on a busy machine.
        await expect.poll(async () => {
          const arrow = await box(cdp, 'arrow');
          return Math.abs(arrow.border[0]! - 178) < .5 && Math.abs(arrow.border[1]! - 118) < .5;
        }, { timeout: 5000 }).toBe(true);
        await page.screenshot({ path: join(dir, `${path.slice(1)}-${visit}.png`) });
        const arrow = await box(cdp, 'arrow');
        expect(arrow.width).toBe(22);
        expect(arrow.height).toBe(24);
        expect(arrow.border[0]).toBeCloseTo(178, 0);
        expect(arrow.border[1]).toBeCloseTo(118, 0);
        const face = await box(cdp, 'face');
        expect(face.width).toBe(26);
        expect(face.height).toBe(26);
        const checkbox = page.getByRole('checkbox', { name: 'Received' });
        const target = await checkbox.boundingBox();
        await tab.overlay({ kind: 'click', x: target!.x + target!.width / 2, y: target!.y + target!.height / 2 });
        await checkbox.check({ timeout: 3000 });
        expect(await checkbox.isChecked()).toBe(true);
        expect(await tab.snapshot()).not.toContain('Inventory tester');
        // The page's policy remains enforced; the overlay must not disable CSP globally.
        if (path !== '/plain') {
          expect(await page.evaluate("document.querySelector('orqestria-overlay').shadowRoot")).toBeNull();
          expect(await page.evaluate("document.body.style.color = ''; const s = document.createElement('style'); s.textContent = 'body { color: rgb(1, 2, 3) }'; document.head.append(s); getComputedStyle(document.body).color")).not.toBe('rgb(1, 2, 3)');
        }
      }
    } finally {
      await cdp.detach();
      await tab.close();
    }
  });

  it.each(['/plain', '/strict', '/nonce', '/self-only'])('shows the portrait on %s', async (path) => {
    const tab = await driver.open(url + path, { agentName: 'Inventory tester', portrait: RED, waitingLabel: 'Waiting' });
    const cdp = await context.newCDPSession(context.pages().find((candidate) => candidate.url() === url + path)!);
    try {
      await tab.overlay({ kind: 'move', x: 180, y: 120 });
      await expect.poll(() => facePixel(cdp), { timeout: 5000 }).toEqual([255, 0, 0, 255]);
      expect((await box(cdp, 'face')).width).toBe(26);
    } finally {
      await cdp.detach();
      await tab.close();
    }
  });
});
