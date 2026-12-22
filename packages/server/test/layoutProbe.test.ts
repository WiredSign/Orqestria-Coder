import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { captureWithChrome, findChrome, previewReport, type Shot } from '../src/preview.ts';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const PAGES: Record<string, string> = {
  '/clean': `<main style="max-width:40rem;margin:auto;font:16px system-ui;color:#222;background:#fff">
    <h1>Bookings</h1><p style="color:#767676">Muted but readable: 4.5 to 1.</p><p style="color:#949494">Lighter, about 3 to 1, still allowed.</p>
    <img src="/pixel.png" width="1" height="1" alt=""></main>`,
  '/broken': `<main style="font:16px system-ui">
    <div style="width:900px;background:#eee">A table wider than a phone</div>
    <p style="color:#d9d9d9;background:#fff">Unreadable grey on white</p>
    <p style="color:oklch(0.93 0 0)">Also unreadable, written in oklch</p>
    <img src="/missing.png" width="40" height="40" alt="Logo">
    <p style="font-size:9px">Fine print</p></main>`,
};
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function serve(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/pixel.png') return void res.writeHead(200, { 'content-type': 'image/png' }).end(PIXEL);
    const page = PAGES[req.url ?? ''];
    if (!page) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><body style="margin:0">${page}</body></html>`);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const rules = (shot: Shot | undefined) => (shot?.layout ?? []).map((f) => `${f.rule}${f.blocking ? '!' : ''}`).sort();

describe.skipIf(!findChrome())('the layout the try-out measures', () => {
  it('finds overflow, broken images and unreadable text, and leaves readable muted text alone', async () => {
    const base = await serve();
    const shots = await captureWithChrome({
      baseUrl: base,
      screens: [{ path: '/clean', title: 'Clean', click: [], waitFor: null }, { path: '/broken', title: 'Broken', click: [], waitFor: null }],
      viewports: ['desktop', 'mobile'],
      signal: new AbortController().signal,
    });
    const at = (title: string, viewport: string) => shots.find((s) => s.screen.title === title && s.viewport === viewport);
    expect(rules(at('Clean', 'desktop'))).toEqual([]);
    expect(rules(at('Clean', 'mobile'))).toEqual([]);
    // 900 px fit a desktop: only the phone scrolls sideways.
    expect(rules(at('Broken', 'desktop'))).toEqual(['broken-image!', 'low-contrast!', 'tiny-text']);
    expect(rules(at('Broken', 'mobile'))).toEqual(['broken-image!', 'horizontal-overflow!', 'low-contrast!', 'tiny-text']);
    const contrast = at('Broken', 'desktop')!.layout!.find((f) => f.rule === 'low-contrast')!;
    expect(contrast.detail).toContain('Unreadable grey on white');
    expect(contrast.detail).toContain('Also unreadable');
    expect(at('Broken', 'mobile')!.layout!.find((f) => f.rule === 'horizontal-overflow')!.detail).toContain('A table wider than a phone');

    const report = previewReport({ heading: 'Try-out.', outcome: { url: base, shots, error: null, log: '', durationMs: 1 }, screensFrom: 'lead' });
    expect(report).toContain('Layout (mobile): horizontal-overflow');
  }, 60_000);
});
