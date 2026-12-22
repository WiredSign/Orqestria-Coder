/**
 * What a named screen must show (preview.ts, tryout.ts): a page that refuses, is missing, is another page (a sign-in)
 * or breaks at a smaller size is not a screen that was shown, and its empty, loading and failing states can be opened.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { captureWithChrome, findChrome, parseScreens, SCREENS_BLOCK, SCREENS_FENCE, type Screen } from '../src/preview.ts';
import { screensToCheck } from '../src/orchestrator/checks.ts';
import type { Project } from '../src/projects.ts';
import { TryoutService } from '../src/tryout.ts';
import { acceptedScreens, phaseResultTools } from '../src/workflow/resultMcp.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
});

const posts: string[] = [];
const html = (body: string, head = '<meta name="viewport" content="width=device-width, initial-scale=1">') => `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;font:16px system-ui">${body}</body></html>`;
const LIST = `<h1>Invoices</h1><p id="out">Loading invoices</p><script>
  fetch('/api/invoices').then((r) => { if (!r.ok) throw r; return r.json(); })
    .then((rows) => { out.textContent = rows.length ? rows.map((r) => r.name).join(', ') : 'No invoices yet'; })
    .catch(() => { out.textContent = 'Could not load the invoices'; });
</script>`;

async function serve(): Promise<string> {
  posts.length = 0;
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const page = (status: number, body: string, head?: string) => void res.writeHead(status, { 'content-type': 'text/html' }).end(html(body, head));
    if (url === '/api/invoices') return void res.writeHead(200, { 'content-type': 'application/json' }).end('[{"name":"March"}]');
    if (url === '/admin') return void res.writeHead(302, { location: '/login' }).end();
    if (url === '/login') return page(200, '<h1>Welcome</h1><form><label>Password <input type="password"></label><button>Go</button></form>');
    if (url === '/wide') return page(200, '<h1>Prices</h1><div style="width:700px">A table wider than a phone</div>');
    if (url === '/wide-tablet') return page(200, '<h1>Prices</h1><style>@media(min-width:600px) and (max-width:900px){#t{width:1000px}}</style><div id="t">Only a tablet breaks</div>');
    if (url === '/desktop-only') return page(200, '<h1>Back office</h1><div style="width:1100px">Made for one size</div>', '');
    if (url === '/list') return page(200, LIST);
    if (url === '/save' && req.method === 'POST') { posts.push(url); return void res.writeHead(200).end('ok'); }
    if (url === '/form') return page(200, `<h1>Note</h1><label>Text <input id="t"></label><button onclick="fetch('/save',{method:'POST'}).then(()=>{o.textContent='Saved: '+t.value})">Save</button><p id="o"></p>`);
    const status = Number(/^\/status\/(\d+)$/.exec(url)?.[1] ?? (url === '/' || url === '/ok' ? 200 : 404));
    page(status, `<h1>Answer ${status}</h1>`);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const screensOf = (...entries: unknown[]): Screen[] => parseScreens(`\`\`\`${SCREENS_FENCE}\n${JSON.stringify(entries)}\n\`\`\``)!;
const project = (settings: Record<string, unknown>): Project => ({ id: 'p', name: 'P', repoPath: '/nowhere', defaultBranch: 'main', priority: 0, settings, status: 'active', createdAt: '', updatedAt: '' });

async function tryOut(entry: unknown, settings: Record<string, unknown> = {}) {
  const url = await serve();
  const service = new TryoutService({
    previews: { enabled: () => true, capture: captureWithChrome, run: async () => { throw new Error('not used'); } },
    launch: () => ({ hasRecipe: () => true, startForPreview: async () => ({ state: 'running', environmentId: 'e', url, dbCopy: false, env: {} }), release: async () => undefined }),
    changedFiles: async () => [],
  });
  return service.run({ project: project(settings), workItemId: 'w', cwd: '/w', screens: screensOf(entry), named: true, signal: new AbortController().signal });
}

describe.skipIf(!findChrome())('a named screen on a real page', { timeout: 60_000 }, () => {
  it('is shown when it loads, at the three sizes', async () => {
    const result = await tryOut({ path: '/ok', title: 'Ok', expectText: 'Answer 200' });
    expect(result.verdict).toEqual({ kind: 'shown' });
    expect(result.shots.map((s) => s.viewport)).toEqual(['desktop', 'tablet', 'mobile']);
  });

  it.each([401, 403, 404, 500])('goes back when it answers with HTTP %i', async (status) => {
    expect((await tryOut({ path: `/status/${status}`, title: 'Page' })).verdict).toMatchObject({ kind: 'sent_back', cause: 'screen', status });
  });

  it('is shown when the error page is the screen that was asked for, and goes back when it is not that answer', async () => {
    expect((await tryOut({ path: '/status/404', title: 'Not found', expectStatus: 404 })).verdict).toEqual({ kind: 'shown' });
    expect((await tryOut({ path: '/ok', title: 'Not found', expectStatus: 404 })).verdict).toMatchObject({ kind: 'sent_back', status: 200 });
  });

  it('goes back when a sign-in page came instead, though the developer expected nothing in particular', async () => {
    const { verdict } = await tryOut({ path: '/admin', title: 'Admin' });
    expect(verdict).toMatchObject({ kind: 'sent_back', content: true });
    expect(verdict.kind === 'sent_back' && verdict.evidence).toContain('/login');
    expect((await tryOut({ path: '/login', title: 'Sign in' })).verdict).toEqual({ kind: 'shown' });
  });

  it('goes back when the content or the operation it names is not there', async () => {
    expect((await tryOut({ path: '/ok', title: 'A', expectText: 'Invoices' })).verdict).toMatchObject({ kind: 'sent_back', content: true });
    expect((await tryOut({ path: '/ok', title: 'A', click: ['#nope'] })).verdict).toMatchObject({ kind: 'sent_back', content: true });
  });

  it('goes back when a responsive page breaks on a phone or only on a tablet, unless that size is not its own', async () => {
    expect((await tryOut({ path: '/wide', title: 'Prices' })).verdict).toMatchObject({ kind: 'sent_back', layout: true });
    expect((await tryOut({ path: '/wide-tablet', title: 'Prices' })).verdict).toMatchObject({ kind: 'sent_back', layout: true });
    expect((await tryOut({ path: '/wide', title: 'Prices', sizes: ['desktop'] })).verdict).toEqual({ kind: 'shown' });
    expect((await tryOut({ path: '/wide', title: 'Prices' }, { preview: { mobile: false } })).verdict).toEqual({ kind: 'shown' });
  });

  it('measures a page that does not adapt to a phone at the desktop size only', async () => {
    const result = await tryOut({ path: '/desktop-only', title: 'Back office' });
    expect(result.verdict).toEqual({ kind: 'shown' });
    expect(result.shots.map((s) => s.viewport)).toEqual(['desktop']);
  });

  it('performs the steps once, whatever the number of sizes', async () => {
    const result = await tryOut({ path: '/form', title: 'Note', steps: [{ fill: 'Text', value: 'call back' }, { click: 'Save' }], expectText: 'Saved: call back' });
    expect(result.verdict).toEqual({ kind: 'shown' });
    expect(result.shots).toHaveLength(3);
    expect(posts).toHaveLength(1);
  });

  it('opens the empty, loading, failing and extreme states by answering the page’s own requests', async () => {
    const url = '/api/invoices';
    const base = { path: '/list', title: 'Invoices', sizes: ['desktop'] };
    for (const [state, response, text] of [
      ['empty', { url, json: [] }, 'No invoices yet'],
      ['loading', { url, hold: true }, 'Loading invoices'],
      ['error', { url, status: 500 }, 'Could not load the invoices'],
      ['extreme', { url, json: [{ name: 'A very long name' }] }, 'A very long name'],
    ] as const) {
      const result = await tryOut({ ...base, state, responses: [response], expectText: text });
      expect(result.verdict, state).toEqual({ kind: 'shown' });
      expect(result.report).toContain(state);
    }
    // The working state is never made up, and an answer the page did not ask for shows no state.
    expect((await tryOut({ ...base, state: 'success', responses: [{ url, json: [{ name: 'Invented' }] }], expectText: 'Invented' })).verdict).toMatchObject({ kind: 'sent_back', content: true });
    expect((await tryOut({ ...base, state: 'empty', responses: [{ url: '/api/other', json: [] }] })).verdict).toMatchObject({ kind: 'sent_back', content: true });
  });
});

describe('the screens of the next try-out', () => {
  it('keeps one path in several states, and the corrected declaration instead of the one sent back', () => {
    const [empty, failing, old, gone] = screensOf({ path: '/a', state: 'empty' }, { path: '/a', state: 'error' }, { path: '/b' }, { path: '/c' });
    const fixed = { ...old!, signedIn: true as const };
    expect(screensToCheck([empty!, failing!, fixed], [old!, gone!, gone!])).toEqual([empty, failing, fixed, gone]);
  });
});

describe('what the developer is told to declare', () => {
  it('the tool takes every field the block takes, and asks for what must be visible', () => {
    const tool = phaseResultTools({ role: 'lead', phaseKind: 'work' as never, screens: true }).find((t) => t.name === 'submit_screens')!;
    const schema = JSON.stringify(tool.inputSchema);
    for (const field of ['expectText', 'expectSelector', 'expectStatus', 'steps', 'state', 'responses', 'sizes']) expect(schema).toContain(`"${field}"`);
    expect(screensOf(...JSON.parse(SCREENS_BLOCK.example) as unknown[])[0]!.expectText).toBeTruthy();
  });

  it('the tool takes a whole declaration, and says at once what is missing or unusable', () => {
    const screen = { path: '/orders', title: 'Orders', expectText: 'No orders', state: 'empty', responses: [{ url: '/api/orders', json: [] }], steps: [{ click: 'Refresh' }], sizes: ['mobile'] };
    expect(acceptedScreens({ screens: [screen] })).toEqual([{ ...screen, click: [], waitFor: null }]);
    expect(acceptedScreens({ screens: [] })).toEqual([]);
    expect(() => acceptedScreens({ screens: [{ path: '/orders', title: 'Orders' }] })).toThrow('expectText');
    expect(() => acceptedScreens({ screens: [{ ...screen, state: 'success' }] })).toThrow('success');
    expect(() => acceptedScreens({ screens: [{ ...screen, steps: [{ hover: 'Menu' }] }] })).toThrow('steps');
  });

  it('refuses a step the runner does not know instead of skipping it', () => {
    expect(screensOf({ path: '/x', steps: [{ hover: 'Menu' }] })[0]!.invalid).toContain('steps');
  });
});
