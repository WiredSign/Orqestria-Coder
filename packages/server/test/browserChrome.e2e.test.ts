/**
 * The Chrome driver against a real Chrome, on a local page. Opt-in: it opens a visible window, so it
 * runs only with ORQESTRIA_E2E_CHROME=1 and a Chrome on this machine. The profile is a scratch one.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { ChromeDriver, type ChromeContext } from '../src/browser/chrome.ts';
import type { BrowserContext } from 'playwright-core';
import { findChrome } from '../src/preview.ts';
import { cleanup, scratchDir } from './helpers.ts';

const enabled = process.env.ORQESTRIA_E2E_CHROME === '1' && findChrome() !== null;
const PAGE = `<!doctype html><title>Test</title><label>Name <input id="name"></label>
<button onclick="document.getElementById('out').textContent = 'clicked ' + document.getElementById('name').value">Save</button>
<p id="out"></p>`;

describe.skipIf(!enabled)('the Chrome driver with a real Chrome', () => {
  let dir: string;
  let server: Server;
  let url: string;
  let driver: ChromeDriver;
  let context: BrowserContext;

  beforeAll(async () => {
    dir = scratchDir();
    server = createServer((req, res) => {
      if (req.url?.startsWith('/csp')) {
        const policy = req.url.includes('nonce') ? "default-src 'none'; style-src 'nonce-fixture'" : "default-src 'none'; style-src 'self'";
        res.writeHead(200, {'Content-Type':'text/html','Content-Security-Policy':policy}).end(`<!doctype html><title>Restricted page</title><style>body{background:rgb(255,0,0)}</style><script>globalThis.inlineWasRun=true</script><form action="/saved"><button>Save</button></form>`);
      } else if (req.url === '/tall') res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Tall</title><div style="height:3000px">Top</div><p>Bottom</p>');
      else res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    driver = new ChromeDriver({ home: join(dir, 'home'), launch: async (profile, options) => {
      const {chromium}=await import('playwright-core');
      context=await chromium.launchPersistentContext(profile, options);
      return context as unknown as ChromeContext;
    } });
  });

  afterAll(async () => {
    await driver?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup(dir);
  });

  it('types, clicks and reads the page, with the overlay out of the page\'s reach', async () => {
    const tab = await driver.open(url, { agentName: 'Mira', portrait: null, waitingLabel: 'Waiting for you' });
    const before = await tab.snapshot();
    const field = /textbox "Name" \[ref=(\w+)\]/.exec(before)?.[1];
    const button = /button "Save" \[ref=(\w+)\]/.exec(before)?.[1];
    expect(field && button).toBeTruthy();
    // The overlay is not part of what the page (and the snapshot) sees.
    expect(before).not.toContain('Mira');
    await tab.overlay({ kind: 'say', text: 'Typing the name' });
    expect(await tab.type(field!, 'Ada', false)).toBe('done');
    await tab.overlay({ kind: 'click', x: 10, y: 10 });
    expect(await tab.click(button!)).toBe('done');
    expect(await tab.snapshot()).toContain('clicked Ada');
    // The overlay is on the page now, and still not in what the agent reads.
    expect(await tab.snapshot()).not.toContain('Mira');
    expect(await tab.snapshot()).not.toContain('Typing the name');
    const png = await tab.screenshot();
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    await tab.close();
    expect(existsSync(driver.profileDir())).toBe(true);
  }, 60_000);

  it('photographs the page at a phone width on request, and gives the tab its own width back', async () => {
    const tab = await driver.open(url, null);
    const widthOf = (png: Buffer) => png.readUInt32BE(16);
    const heightOf = (png: Buffer) => png.readUInt32BE(20);
    const own = widthOf(await tab.screenshot());
    const phone = await tab.screenshot({ width: 375 });
    expect(widthOf(phone) % 375).toBe(0);
    expect(widthOf(phone)).toBeLessThan(own);
    expect(widthOf(await tab.screenshot())).toBe(own);
    // A size that stays: the page is read and photographed at it until it is reset.
    expect(await tab.resize(375)).toEqual({ width: 375, height: 812 });
    expect(widthOf(await tab.screenshot())).toBe(widthOf(phone));
    const visible = heightOf(await tab.screenshot());
    await tab.goto(`${url}tall`);
    expect(heightOf(await tab.screenshot({ full: true }))).toBeGreaterThan(visible);
    expect(await tab.resize(null)).toBeNull();
    expect(widthOf(await tab.screenshot())).toBe(own);
    await tab.close();
  }, 60_000);

  it('a second launch on a profile in use says so in words', async () => {
    const first = await driver.open(url, null);
    const second = new ChromeDriver({ home: join(dir, 'home') });
    await expect(second.open(url, null)).rejects.toEqual(new DomainError('conflict', m.srv_mcp_browser_profile_in_use()));
    await second.close();
    await first.close();
  }, 60_000);

  it.each(['self','nonce'])('keeps the cursor small without relaxing a %s-only style policy',async policy=>{
    const target=`${url}csp-${policy}`;
    const tab=await driver.open(target,{agentName:'Mira',portrait:null,waitingLabel:'Waiting for you'});
    await tab.overlay({kind:'move',x:80,y:80});
    const page=context.pages().find(p=>p.url()===target)!;
    const cdp=await context.newCDPSession(page);
    type Node={nodeId:number;nodeName:string;attributes?:string[];children?:Node[];shadowRoots?:Node[]};
    const findArrow=(node:Node):Node|undefined=>node.nodeName==='svg'&&node.attributes?.includes('arrow')?node:[...(node.children??[]),...(node.shadowRoots??[])].map(findArrow).find(Boolean);
    const tree=await cdp.send('DOM.getDocument',{depth:-1,pierce:true});
    const arrow=findArrow(tree.root);
    expect(arrow).toBeDefined();
    expect((await cdp.send('DOM.getBoxModel',{nodeId:arrow!.nodeId})).model).toMatchObject({width:22,height:24});
    expect(await page.evaluate('globalThis.inlineWasRun ?? false')).toBe(false);
    expect(await page.evaluate('getComputedStyle(document.body).backgroundColor')).not.toBe('rgb(255, 0, 0)');
    writeFileSync(join(dir,`cursor-csp-${policy}.png`),await tab.screenshot());
    const snapshot=await tab.snapshot();
    expect(snapshot).not.toContain('Mira');
    const button=/button "Save" \[ref=(\w+)\]/.exec(snapshot)?.[1];
    expect(button).toBeTruthy();
    await tab.click(button!);
    expect(tab.url()).toContain('/saved');
    await cdp.detach();await tab.close();
  },60_000);
});
