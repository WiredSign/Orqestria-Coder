/**
 * Shared parts of the attachments in the Agent Hub composer and the task modal (ContentTrail's
 * ai-chat upload and task-board attachments): file type icons and sizes, ContentTrail's drag
 * counter, thumbnails loaded through the API (it needs the token, so an <img src> cannot fetch the
 * file itself), and a preview dialog for pictures and PDFs. Other files download.
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type Attachment, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { createPdfPreview } from './pdfPreview';

/** ContentTrail's limits: 10 MB for a file in the chat, 25 MB for a task attachment. */
export const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TASK_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MESSAGE_FILES = 10;
/** ContentTrail's composer list, with the Office files the agents can read as well. */
export const CHAT_ACCEPT = '.pdf,.doc,.docx,.txt,.md,.csv,.png,.jpg,.jpeg,.webp,.gif,.xlsx,.pptx,.odt,.rtf,.json';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** ContentTrail's formatted_size: "1.2 MB", "340 KB", "12 B" (the decimal sign as the locale writes it: "1,2 MB"). */
export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${new Intl.NumberFormat(getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }).format(bytes / 1024 / 1024)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export type FileTone = 'image' | 'pdf' | 'doc' | 'sheet' | 'slide' | 'text' | 'file';

/** The icon, colour and short type label of a file ("PDF", "DOCX"). */
export function fileVisual(name: string, kind?: string, mime?: string): { tone: FileTone; icon: string; label: string } {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const label = ext ? ext.toUpperCase() : m.task_attachments_type_file();
  if (kind === 'image' || (!kind && (IMAGE_TYPES.has(mime ?? '') || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)))) return { tone: 'image', icon: 'bxs-file-image', label };
  if (kind === 'pdf' || ext === 'pdf') return { tone: 'pdf', icon: 'bxs-file-pdf', label: 'PDF' };
  if (['doc', 'docx', 'odt', 'rtf', 'pages'].includes(ext)) return { tone: 'doc', icon: 'bxs-file-doc', label };
  if (['xls', 'xlsx', 'ods', 'csv', 'tsv'].includes(ext)) return { tone: 'sheet', icon: 'bx-spreadsheet', label };
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return { tone: 'slide', icon: 'bx-slideshow', label };
  if (ext === 'md' || ext === 'markdown') return { tone: 'text', icon: 'bxs-file-md', label };
  if (ext === 'json') return { tone: 'text', icon: 'bxs-file-json', label };
  if (kind === 'text' || ['txt', 'log', 'yaml', 'yml', 'xml', 'html', 'svg'].includes(ext)) return { tone: 'text', icon: 'bxs-file-txt', label };
  return { tone: 'file', icon: 'bx-file', label };
}

/** A picture the browser can show as a thumbnail before it is uploaded. */
export function isPreviewable(file: File): boolean {
  return IMAGE_TYPES.has(file.type);
}

/** Files on a drag (not text or a link being dragged). */
export function draggingFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files'); // i18n-ignore
}

/**
 * ContentTrail's drag counter (handleDragEnter / handleDragLeave / handleDrop): enter and leave
 * fire for every child, so the overlay shows while the count is above zero.
 */
export function trackFileDrag(target: HTMLElement, handlers: { onDragging: (dragging: boolean) => void; onDrop: (files: File[], event: DragEvent) => void; accept?: (event: DragEvent) => boolean }): void {
  let counter = 0;
  const accepts = (event: DragEvent) => draggingFiles(event) && (handlers.accept?.(event) ?? true);
  target.addEventListener('dragenter', (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    counter++;
    handlers.onDragging(true);
  });
  target.addEventListener('dragover', (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  target.addEventListener('dragleave', (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    counter--;
    if (counter <= 0) {
      counter = 0;
      handlers.onDragging(false);
    }
  });
  target.addEventListener('drop', (event) => {
    if (!accepts(event)) return;
    event.preventDefault();
    counter = 0;
    handlers.onDragging(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) handlers.onDrop(files, event);
  });
}

/** Files pasted from the clipboard (a screenshot, a copied file); a pasted name-less image gets one. */
export function pastedFiles(event: ClipboardEvent): File[] {
  const files: File[] = [];
  for (const item of Array.from(event.clipboardData?.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(namePasted(file));
  }
  return files;
}

/** A screenshot comes off the clipboard as "image.png"; it is named "Pasted image <date>.png" (in the person's language). */
export function namePasted(file: File): File {
  if (file.name && file.name !== 'image.png') return file;
  const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  return new File([file], `${m.task_attachments_pasted_name({ stamp })}.${ext}`, { type: file.type });
}

/** A thumbnail of an uploaded picture; it shows once the bytes are loaded. */
export function attachmentImage(client: OrqestriaClient, attachment: Pick<Attachment, 'id' | 'name'>, className: string): HTMLImageElement {
  const img = h('img', { class: className, alt: attachment.name, loading: 'lazy', decoding: 'async' });
  img.classList.add('is-loading');
  client.attachmentUrl(attachment.id).then((url) => {
    img.src = url;
    img.classList.remove('is-loading');
  }).catch(() => {
    img.classList.remove('is-loading');
    img.classList.add('is-broken');
    img.title = m.task_attachments_load_failed({ name: attachment.name });
  });
  return img;
}

/** Pictures and PDFs open over the current page; everything else downloads. */
export async function openAttachment(client: OrqestriaClient, attachment: Attachment, gallery?: readonly Attachment[]): Promise<void> {
  if (attachment.kind === 'image') {
    showLightbox(client, attachment, gallery?.filter((item) => item.kind === 'image'));
    return;
  }
  if (attachment.kind === 'pdf') {
    const preview = createPdfPreview(() => client.attachmentBytes(attachment.id), attachment.name);
    showPreview(client, attachment, preview.element, preview.dispose);
    return;
  }
  download(await client.attachmentUrl(attachment.id), attachment.name);
}

export async function downloadAttachment(client: OrqestriaClient, attachment: Attachment): Promise<void> {
  download(await client.attachmentUrl(attachment.id), attachment.name);
}

function download(url: string, name: string): void {
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : String(error);
}

export interface LightboxPicture {
  id?: string;
  name: string;
  size?: number;
  download?: Attachment;
  render: () => HTMLElement;
}

const SWIPE_THRESHOLD_PX = 40;

/** The picture full size over the page, as a modal dialog of its own (so it shows above the task modal too). */
export function showLightbox(client: OrqestriaClient, attachment: Attachment, gallery?: readonly Attachment[]): void {
  const images = gallery?.filter((item) => item.kind === 'image');
  const list = images && images.length > 1 && images.some((item) => item.id === attachment.id) ? images : [attachment];
  const index = Math.max(0, list.findIndex((item) => item.id === attachment.id));
  showPictureLightbox(
    client,
    list.map((item) => ({
      id: item.id,
      name: item.name,
      size: item.size,
      download: item,
      render: () => attachmentImage(client, item, 'cai-lightbox__img'),
    })),
    index,
  );
}

/** Shows one or more pictures in the lightbox; when several are present, bottom arrows, arrow keys and horizontal drag step through them. */
export function showPictureLightbox(client: OrqestriaClient | undefined, items: readonly LightboxPicture[], initialIndex = 0, opener?: HTMLElement): void {
  if (!items.length) return;
  let index = Math.min(Math.max(0, initialIndex), items.length - 1);
  const multiple = items.length > 1;
  const format = new Intl.NumberFormat(getLocale());
  const prevButton = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_previous(), 'aria-label': m.common_previous() }, icon('bx-chevron-left'));
  const nextButton = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_next(), 'aria-label': m.common_next() }, icon('bx-chevron-right'));
  const countEl = h('span', { class: 'cai-lightbox__count', 'aria-live': 'polite' });
  const nameEl = h('span', { class: 'cai-lightbox__name' });
  const sizeEl = h('span', { class: 'cai-lightbox__size' });
  const save = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_download() }, icon('bx-download'));
  const closeButton = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_close(), 'aria-label': m.common_close() }, icon('bx-x'));
  save.addEventListener('click', () => {
    const target = items[index]?.download;
    if (client && target) void downloadAttachment(client, target);
  });
  let preview = items[index]!.render();
  const bar = h('figcaption', { class: 'cai-lightbox__bar' },
    ...(multiple ? [prevButton, countEl, nextButton] : []),
    nameEl,
    sizeEl,
    save,
    closeButton);
  const figure = h('figure', { class: `cai-lightbox__figure${multiple ? ' is-swipeable' : ''}` }, preview, bar);
  const dialog = h('dialog', { class: 'cai-lightbox', 'aria-label': items[index]!.name }, figure);

  const sync = (swapImage: boolean) => {
    const current = items[index]!;
    if (swapImage) {
      const nextPreview = current.render();
      preview.replaceWith(nextPreview);
      preview = nextPreview;
    }
    dialog.setAttribute('aria-label', current.name);
    nameEl.textContent = current.name;
    nameEl.title = current.name;
    if (current.size !== undefined) {
      sizeEl.hidden = false;
      sizeEl.textContent = formatSize(current.size);
    } else {
      sizeEl.hidden = true;
      sizeEl.textContent = '';
    }
    if (client && current.download) {
      save.hidden = false;
      save.setAttribute('aria-label', m.task_attachments_download({ name: current.name }));
    } else {
      save.hidden = true;
    }
    if (multiple) {
      prevButton.disabled = index <= 0;
      nextButton.disabled = index >= items.length - 1;
      countEl.textContent = `${format.format(index + 1)} / ${format.format(items.length)}`;
    }
  };
  const step = (delta: number) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= items.length) return;
    index = nextIndex;
    sync(true);
  };
  prevButton.addEventListener('click', () => step(-1));
  nextButton.addEventListener('click', () => step(1));

  let dragStart: { x: number; y: number } | null = null;
  let swipedAt = 0;
  if (multiple) {
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        step(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        step(1);
      }
    });
    const startDrag = (x: number, y: number, target: EventTarget | null) => {
      if ((target as Element | null)?.closest('.cai-lightbox__bar')) return;
      dragStart = { x, y };
      figure.classList.add('is-dragging');
    };
    const endDrag = (x: number, y: number) => {
      if (!dragStart) return;
      const dx = x - dragStart.x;
      const dy = y - dragStart.y;
      dragStart = null;
      figure.classList.remove('is-dragging');
      if (Math.abs(dx) >= SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy)) {
        swipedAt = Date.now();
        step(dx < 0 ? 1 : -1);
      }
    };
    const cancelDrag = () => {
      dragStart = null;
      figure.classList.remove('is-dragging');
    };
    figure.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target instanceof HTMLImageElement) event.preventDefault();
      startDrag(event.clientX, event.clientY, event.target);
    });
    figure.addEventListener('pointerup', (event) => endDrag(event.clientX, event.clientY));
    figure.addEventListener('pointercancel', cancelDrag);
    figure.addEventListener('touchstart', (event) => {
      const touch = event.touches[0];
      if (touch) startDrag(touch.clientX, touch.clientY, event.target);
    }, { passive: true });
    figure.addEventListener('touchend', (event) => {
      const touch = event.changedTouches[0];
      if (touch) endDrag(touch.clientX, touch.clientY);
    });
    figure.addEventListener('touchcancel', cancelDrag);
  }

  sync(false);
  const owner = opener?.closest('dialog');
  const ownerClosed = () => dialog.close();
  closeButton.addEventListener('click', () => dialog.close());
  // A click beside the picture closes it, as on the backdrop (unless finishing a swipe).
  dialog.addEventListener('click', (event) => {
    if (Date.now() - swipedAt < 250) return;
    if (event.target === dialog || event.target === figure) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    owner?.removeEventListener('close', ownerClosed);
    if (opener?.isConnected) opener.focus();
  }, { once: true });
  owner?.addEventListener('close', ownerClosed, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal?.();
  closeButton.focus({ preventScroll: true });
}

function showPreview(client: OrqestriaClient, attachment: Attachment, preview: HTMLElement, dispose?: () => void): void {
  const closeButton = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_close(), 'aria-label': m.common_close() }, icon('bx-x'));
  const save = h('button', { type: 'button', class: 'cai-lightbox__btn', title: m.common_download(), 'aria-label': m.task_attachments_download({ name: attachment.name }) }, icon('bx-download'));
  save.addEventListener('click', () => void downloadAttachment(client, attachment));
  const figure = h('figure', { class: 'cai-lightbox__figure' },
    preview,
    h('figcaption', { class: 'cai-lightbox__bar' },
      h('span', { class: 'cai-lightbox__name', title: attachment.name }, attachment.name),
      h('span', { class: 'cai-lightbox__size' }, formatSize(attachment.size)),
      save, closeButton));
  const dialog = h('dialog', { class: 'cai-lightbox', 'aria-label': attachment.name }, figure);
  closeButton.addEventListener('click', () => dialog.close());
  // A click beside the picture closes it, as on the backdrop.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || event.target === figure) dialog.close();
  });
  dialog.addEventListener('close', () => { dispose?.(); dialog.remove(); }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal?.();
  closeButton.focus({ preventScroll: true });
}
