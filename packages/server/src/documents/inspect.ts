import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { m, verbatim } from '@orqestria/i18n';
import { chromium, type Browser } from 'playwright-core';
import { DomainError } from '../errors.ts';
import { findChrome } from '../preview.ts';

export interface PdfPage { page: number; width: number; height: number; text: string; png: Buffer }
export interface InspectOptions { maxPages?: number; endpoint?: () => Promise<string>; signal?: AbortSignal }

/** PDF.js in an isolated, disposable browser context. Only local library bytes and this PDF are served. */
export async function inspectPdf(pdf: Buffer, options: InspectOptions = {}): Promise<{ pages: PdfPage[] }> {
  if (pdf.subarray(0, 5).toString() !== '%PDF-' || pdf.length > 25 * 1024 * 1024) throw new DomainError('validation_error', m.srv_documents_invalid());
  if (options.signal?.aborted) throw new DomainError('conflict', m.srv_documents_timeout());
  const executablePath = findChrome();
  if (!executablePath && !options.endpoint) throw new DomainError('conflict', m.srv_documents_unavailable());
  const root = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
  const resources = new Map<string, { body: Buffer | string; contentType: string }>([
    ['/', { body: '<!doctype html><html><body></body></html>', contentType: 'text/html' }],
    ['/document.pdf', { body: pdf, contentType: 'application/pdf' }],
    ['/pdf.mjs', { body: await readFile(join(root, 'build/pdf.mjs')), contentType: 'text/javascript' }],
    ['/pdf.worker.mjs', { body: await readFile(join(root, 'build/pdf.worker.mjs')), contentType: 'text/javascript' }],
  ]);
  for (const name of await readdir(join(root, 'wasm'))) if (/\.(wasm|js)$/.test(name)) resources.set(`/wasm/${name}`, { body: await readFile(join(root, 'wasm', name)), contentType: name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' });
  let browser: Browser | undefined;
  const abort = () => { void browser?.close().catch(() => undefined); };
  const timer = setTimeout(abort, 60_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    browser = executablePath ? await chromium.launch({ executablePath, headless: true, timeout: 15_000 }) : await chromium.connectOverCDP(await options.endpoint!(), { timeout: 15_000 });
    if (options.signal?.aborted) throw new DomainError('conflict', m.srv_documents_timeout());
    const context = await browser.newContext({ serviceWorkers: 'block' });
    try {
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        const resource = url.origin === 'http://pdf-studio.local' ? resources.get(url.pathname) : undefined;
        return resource ? route.fulfill({ status: 200, ...resource }) : route.abort('blockedbyclient');
      });
      const page = await context.newPage();
      await page.goto('http://pdf-studio.local/', { timeout: 15_000 });
      // This is browser JavaScript, not evaluated agent input. PDF scripting and network are disabled.
      const result = await page.evaluate(`(async () => {
        const pdfjs = await import('/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';
        const task = pdfjs.getDocument({url:'/document.pdf', isEvalSupported:false, useSystemFonts:false, wasmUrl:'/wasm/'});
        const pdf = await task.promise;
        if (pdf.numPages < 1 || pdf.numPages > ${Math.max(1, Math.min(options.maxPages ?? 60, 60))}) throw new Error('Page limit exceeded');
        const pages = []; let total = 0;
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          const natural = page.getViewport({scale:1});
          const viewport = page.getViewport({scale:Math.min(1.7, 1600 / Math.max(natural.width, natural.height))});
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
          await page.render({canvasContext:canvas.getContext('2d'), canvas, viewport, background:'white'}).promise;
          const text = (await page.getTextContent()).items.map(item => item.str || '').join(' ');
          const png = canvas.toDataURL('image/png').split(',')[1]; total += png.length;
          if (total > 55000000 || text.length > 1000000) throw new Error('Preview size limit exceeded');
          pages.push({page:n,width:canvas.width,height:canvas.height,text,png});
          canvas.width = 0; canvas.height = 0; page.cleanup();
        }
        await task.destroy(); return {pages};
      })()`) as { pages: Array<Omit<PdfPage, 'png'> & { png: string }> };
      return { pages: result.pages.map(p => ({ ...p, png: Buffer.from(p.png, 'base64') })) };
    } finally { await context.close().catch(() => undefined); }
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('validation_error', m.srv_documents_preview({ details: verbatim((error instanceof Error ? error.message : String(error)).slice(0, 2000)) }));
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); await browser?.close().catch(() => undefined); }
}
