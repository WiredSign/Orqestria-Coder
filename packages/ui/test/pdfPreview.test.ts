import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openAttachment } from '../app/attachments';
import type { Attachment, OrqestriaClient } from '../src/client/api';

const pdf = vi.hoisted(() => ({ destroy: vi.fn(async () => undefined), load: vi.fn(), render: vi.fn(), page: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: pdf.load }));
const attachment: Attachment = { id: 'pdf', projectId: 'p', name: 'Report.pdf', kind: 'pdf', mime: 'application/pdf', size: 1000, textChars: 20, createdBy: 'test', createdAt: '' };
const bytes = new Uint8Array([37, 80, 68, 70, 45]);
const client = { attachmentBytes: async () => bytes, attachmentUrl: async () => 'blob:local/report' } as unknown as OrqestriaClient;
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  pdf.render.mockImplementation(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  pdf.page.mockImplementation(async (n: number) => ({ getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render: pdf.render, getTextContent: async () => ({ items: [{ str: `Content of page ${n}` }] }), cleanup: vi.fn() }));
  pdf.load.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage: pdf.page }), destroy: pdf.destroy });
});
afterEach(() => { document.querySelector<HTMLDialogElement>('dialog')?.close(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('renders real PDF pages in the app, exposes text, supports pagination and frees the PDF on close', async () => {
  await openAttachment(client, attachment);
  await vi.waitFor(() => expect(document.querySelector('canvas')).not.toBeNull());
  expect(document.querySelector('iframe')).toBeNull();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Content of page 1'));
  expect(pdf.load).toHaveBeenCalledWith(expect.objectContaining({ data: bytes, stopAtErrors: true }));
  const next = document.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
  const previous = document.querySelector<HTMLButtonElement>('[aria-label="Previous page"]')!;
  expect(previous.disabled).toBe(true); expect(next.disabled).toBe(false);
  next.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Content of page 2'));
  expect(document.body.textContent).toContain('Page 2 of 2');
  expect(next.disabled).toBe(true); expect(previous.disabled).toBe(false);
  document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
  await vi.waitFor(() => expect(pdf.destroy).toHaveBeenCalledOnce());
});

it('shows an honest preview failure while keeping download available', async () => {
  pdf.load.mockImplementation(() => ({ promise: Promise.reject(new Error('Invalid PDF')), destroy: pdf.destroy }));
  await openAttachment(client, attachment);
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Report.pdf'));
  expect(document.querySelector('[aria-label="Download Report.pdf"]')).not.toBeNull();
});
