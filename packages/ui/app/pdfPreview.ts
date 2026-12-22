/** PDF.js draws one page at a time; embedded browsers need no native PDF plugin. */
import { getLocale, m } from '@orqestria/i18n';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { h, icon } from '../src/dom';

export function createPdfPreview(load: () => Promise<Uint8Array>, name: string): { element: HTMLElement; dispose(): void } {
  const status = h('div', { class: 'cai-pdf__status', role: 'status' }, m.common_loading());
  const canvas = h('canvas', { 'aria-hidden': 'true', hidden: true });
  const text = h('div', { class: 'cai-pdf__text' });
  const body = h('div', { class: 'cai-pdf__body', tabindex: 0 }, status, canvas, text);
  const previous = h('button', { type: 'button', class: 'cai-pdf__button', disabled: true, 'aria-label': m.task_attachments_pdf_previous(), title: m.task_attachments_pdf_previous() }, icon('bx-chevron-left'));
  const next = h('button', { type: 'button', class: 'cai-pdf__button', disabled: true, 'aria-label': m.task_attachments_pdf_next(), title: m.task_attachments_pdf_next() }, icon('bx-chevron-right'));
  const count = h('span', { 'aria-live': 'polite' });
  const element = h('section', { class: 'cai-pdf', 'aria-label': name }, body, h('div', { class: 'cai-pdf__pages' }, previous, count, next));
  let closed = false, busy = false, current = 1;
  let task: PDFDocumentLoadingTask | undefined, pdf: PDFDocumentProxy | undefined, rendering: RenderTask | undefined;
  const fail = () => {
    if (closed) return;
    status.hidden = false; status.setAttribute('role', 'alert'); status.textContent = m.task_attachments_load_failed({ name });
    canvas.hidden = true; text.textContent = '';
  };
  const controls = () => { previous.disabled = busy || !pdf || current <= 1; next.disabled = busy || !pdf || current >= pdf.numPages; };
  async function render(n: number) {
    if (!pdf || busy || closed) return;
    current = n; busy = true; controls();
    status.hidden = false; status.setAttribute('role', 'status'); status.textContent = m.common_loading(); canvas.hidden = true; text.textContent = '';
    const format = new Intl.NumberFormat(getLocale());
    count.textContent = m.task_attachments_pdf_page({ page: format.format(n), total: format.format(pdf.numPages) });
    try {
      const page = await pdf.getPage(n);
      try {
        if (closed) return;
        const natural = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2, 2000 / Math.max(natural.width, natural.height)) });
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        rendering = page.render({ canvas, viewport, background: 'white' });
        await rendering.promise;
        const content = await page.getTextContent();
        if (closed) return;
        text.textContent = content.items.map(item => 'str' in item ? item.str : '').join(' ');
        canvas.hidden = false; status.hidden = true; body.scrollTop = 0;
      } finally { page.cleanup(); }
    } catch { fail(); }
    finally { busy = false; rendering = undefined; controls(); }
  }
  previous.addEventListener('click', () => { if (!previous.disabled) void render(current - 1); });
  next.addEventListener('click', () => { if (!next.disabled) void render(current + 1); });
  void (async () => {
    try {
      const [pdfjs, data] = await Promise.all([import('pdfjs-dist'), load()]); if (closed) return;
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      // PDF.js 6 has no eval option. This renders pages only: no PDF scripting or annotation actions.
      task = pdfjs.getDocument({ data, stopAtErrors: true, cMapUrl: '/pdfjs/cmaps/', standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/' });
      pdf = await task.promise; if (closed) return;
      await render(1);
    } catch { fail(); }
  })();
  return { element, dispose() { closed = true; rendering?.cancel(); void task?.destroy().catch(() => undefined); canvas.width = 0; canvas.height = 0; } };
}
