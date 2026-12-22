/**
 * Files in the Agent Hub composer. ContentTrail's paperclip ("Fájl csatolása") opens the hidden
 * file input, and files dragged anywhere over the chat show its drop overlay on the input box
 * (ai-chat/index.blade.php: the hidden input, handleDragEnter/Leave/Drop, the dashed overlay).
 * Unlike ContentTrail, which filed each upload in the Knowledge Base at once, a file is uploaded
 * straight away but sent with the next message: it waits as a thumbnail above the text, where its
 * × takes it off, so several pictures, PDFs and Word documents can go with one message. Pasted
 * screenshots are attached the same way.
 *
 * Sent messages show their files above the bubble: pictures open in the lightbox, documents open
 * or download.
 */
import { m } from '@orqestria/i18n';
import type { Attachment, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import {
  attachmentImage, CHAT_ACCEPT, errorText, fileVisual, formatSize, isPreviewable, MAX_CHAT_FILE_BYTES, MAX_MESSAGE_FILES, openAttachment, pastedFiles, trackFileDrag,
} from './attachments';

interface Pending {
  key: number;
  file: File;
  /** A local preview of a picture, before and after it is uploaded. */
  preview: string | null;
  state: 'waiting' | 'uploading' | 'ready' | 'failed';
  attachment?: Attachment;
  error?: string;
}

export interface ComposerAttachmentsOptions {
  client: OrqestriaClient;
  /** Whose files these are: the project, or with `intake` the New Project discussion. */
  projectId: () => string | null;
  intake?: boolean;
  /** The list changed (the send button follows it). */
  onChange: () => void;
  toast: (text: string) => void;
}

export class ComposerAttachments {
  /** ContentTrail's toolbar icon with the hidden input next to it. */
  readonly button: HTMLButtonElement;
  readonly input: HTMLInputElement;
  /** The thumbnails above the text. */
  readonly strip: HTMLElement;
  /** ContentTrail's drop overlay, covering exactly the input box. */
  readonly overlay: HTMLElement;
  private readonly o: ComposerAttachmentsOptions;
  private items: Pending[] = [];
  private nextKey = 1;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ComposerAttachmentsOptions) {
    this.o = options;
    this.input = h('input', { type: 'file', class: 'hub-file-input', accept: CHAT_ACCEPT, multiple: true, hidden: true, tabindex: -1, 'aria-hidden': 'true' });
    this.input.addEventListener('change', () => {
      if (this.input.files?.length) this.add(Array.from(this.input.files));
      this.input.value = '';
    });
    this.button = h('button', { type: 'button', class: 'hub-icon-btn', title: m.hub_file_attach(), 'aria-label': m.hub_file_attach() }, icon('bx-paperclip'));
    this.button.addEventListener('click', () => this.input.click());
    this.strip = h('div', { class: 'hub-attachments', role: 'list', 'aria-label': m.hub_file_attached(), hidden: true });
    this.overlay = h('div', { class: 'hub-drop', hidden: true, 'aria-hidden': 'true' },
      h('div', { class: 'hub-drop__inner' },
        h('div', { class: 'hub-drop__title' }, icon('bx-cloud-upload'), h('span', {}, m.hub_file_drop())),
        h('span', { class: 'hub-drop__hint' }, m.hub_file_supported())));
  }

  /** Files dragged anywhere over `root` (the whole Agent Hub, as ContentTrail's chat container). */
  attachTo(root: HTMLElement, enabled: () => boolean): void {
    trackFileDrag(root, {
      accept: enabled,
      onDragging: (dragging) => {
        this.overlay.hidden = !dragging;
      },
      onDrop: (files) => this.add(files),
    });
  }

  /** A screenshot or file pasted into the text. */
  handlePaste(event: ClipboardEvent): void {
    const files = pastedFiles(event);
    if (!files.length) return;
    event.preventDefault();
    this.add(files);
  }

  add(files: File[]): void {
    if (!this.o.projectId()) return;
    const room = MAX_MESSAGE_FILES - this.items.length;
    if (room <= 0) {
      this.o.toast(m.hub_file_too_many({ max: MAX_MESSAGE_FILES }));
      return;
    }
    if (files.length > room) this.o.toast(m.hub_file_too_many_added({ max: MAX_MESSAGE_FILES, room }));
    for (const file of files.slice(0, room)) {
      // ContentTrail's check before the upload: "… is too large (max 10 MB)".
      if (file.size > MAX_CHAT_FILE_BYTES) {
        this.o.toast(m.hub_file_too_large({ name: file.name, size: MAX_CHAT_FILE_BYTES / 1024 / 1024 }));
        continue;
      }
      if (!file.size) {
        this.o.toast(m.hub_file_empty({ name: file.name }));
        continue;
      }
      const item: Pending = { key: this.nextKey++, file, preview: isPreviewable(file) ? URL.createObjectURL(file) : null, state: 'waiting' };
      this.items.push(item);
      // One at a time, as ContentTrail uploads them.
      this.queue = this.queue.then(() => this.upload(item));
    }
    this.render();
  }

  /** The uploaded files to send with the message. */
  ids(): string[] {
    return this.ready().map((a) => a.id);
  }

  ready(): Attachment[] {
    return this.items.flatMap((i) => (i.state === 'ready' ? [i.attachment!] : []));
  }

  count(): number {
    return this.items.length;
  }

  /** True while a file is still uploading, or failed and is still in the list. */
  blocking(): boolean {
    return this.items.some((i) => i.state !== 'ready');
  }

  /** The message was sent: the files now belong to it. */
  sent(): void {
    for (const item of this.items) {
      // The sent message shows the same picture from the cache; nothing is fetched again.
      if (item.preview && item.attachment) this.o.client.rememberAttachmentUrl(item.attachment.id, item.preview);
      else if (item.preview) URL.revokeObjectURL(item.preview);
    }
    this.items = [];
    this.render();
  }

  /** Another project: uploads not sent are deleted. */
  clear(): void {
    for (const item of this.items) this.drop(item);
    this.items = [];
    this.render();
  }

  private async upload(item: Pending): Promise<void> {
    const projectId = this.o.projectId();
    if (!this.items.includes(item) || !projectId) return;
    item.state = 'uploading';
    this.render();
    try {
      item.attachment = await this.o.client.uploadAttachment(projectId, item.file, this.o.intake ? { intake: true } : {});
      item.state = 'ready';
      // Removed while it was uploading: it is not wanted.
      if (!this.items.includes(item)) this.drop(item);
    } catch (error) {
      item.state = 'failed';
      item.error = errorText(error);
      this.o.toast(m.hub_file_upload_failed_named({ name: item.file.name, reason: item.error }));
    }
    this.render();
  }

  private remove(item: Pending): void {
    this.items = this.items.filter((i) => i !== item);
    this.drop(item);
    this.render();
  }

  private drop(item: Pending): void {
    if (item.attachment) void this.o.client.discardAttachment(item.attachment.id).catch(() => undefined);
    if (item.preview) URL.revokeObjectURL(item.preview);
  }

  private render(): void {
    this.strip.hidden = !this.items.length;
    this.strip.replaceChildren(...this.items.map((item) => this.renderItem(item)));
    this.o.onChange();
  }

  private renderItem(item: Pending): HTMLElement {
    const name = item.file.name;
    const visual = fileVisual(name, item.attachment?.kind, item.file.type);
    const status = item.state === 'failed' ? m.hub_file_upload_failed_reason({ reason: item.error ?? '' }) : item.state === 'ready' ? `${visual.label} · ${formatSize(item.file.size)}` : m.hub_file_uploading();
    const remove = h('button', { type: 'button', class: 'hub-attach__remove', title: m.common_remove(), 'aria-label': m.hub_file_remove_named({ name }) }, icon('bx-x'));
    remove.addEventListener('click', () => this.remove(item));
    const busy = item.state === 'waiting' || item.state === 'uploading';
    const state = busy
      ? h('span', { class: 'hub-attach__state' }, icon('bx-loader-alt', 'bx-spin'))
      : item.state === 'failed' ? h('span', { class: 'hub-attach__state is-failed' }, icon('bx-error-circle')) : null;
    const attrs = { role: 'listitem', title: `${name}\n${status}`, 'aria-busy': busy ? 'true' : 'false', 'data-state': item.state };
    if (item.preview) {
      const open = h('button', { type: 'button', class: 'hub-attach__open', 'aria-label': m.hub_file_show_named({ name }) }, h('img', { src: item.preview, alt: '' }));
      open.addEventListener('click', () => {
        if (item.attachment) void openAttachment(this.o.client, item.attachment, this.items.flatMap((entry) => (entry.attachment ? [entry.attachment] : [])));
      });
      return h('div', { class: 'hub-attach hub-attach--image', ...attrs }, open, state, remove);
    }
    return h('div', { class: 'hub-attach hub-attach--file', 'data-tone': visual.tone, ...attrs },
      h('span', { class: 'hub-attach__icon' }, icon(visual.icon)),
      h('span', { class: 'hub-attach__text' },
        h('span', { class: 'hub-attach__name' }, name),
        h('span', { class: 'hub-attach__meta' }, item.state === 'ready' ? `${visual.label} · ${formatSize(item.file.size)}` : item.state === 'failed' ? m.hub_file_upload_failed() : m.hub_file_uploading())),
      state, remove);
  }
}

/** A sent message's files, above its bubble: pictures as thumbnails, documents as cards. */
export function renderMessageFiles(client: OrqestriaClient, attachments: Attachment[]): HTMLElement {
  const images = attachments.filter((a) => a.kind === 'image');
  const box = h('div', { class: `hub-msg-files${images.length === 1 ? ' is-single' : ''}` });
  for (const attachment of attachments) {
    if (attachment.kind === 'image') {
      // ContentTrail's chat-image-wrapper: a zoom-in overlay on hover.
      const button = h('button', { type: 'button', class: 'hub-msg-image', title: attachment.name, 'aria-label': m.hub_file_show_named({ name: attachment.name }) },
        attachmentImage(client, attachment, 'hub-msg-image__img'),
        h('span', { class: 'hub-msg-image__overlay' }, icon('bx-zoom-in')));
      button.addEventListener('click', () => void openAttachment(client, attachment, images));
      box.appendChild(button);
      continue;
    }
    const visual = fileVisual(attachment.name, attachment.kind, attachment.mime);
    const card = h('button', { type: 'button', class: 'hub-msg-file', 'data-tone': visual.tone, title: attachment.kind === 'pdf' ? m.hub_file_open_named({ name: attachment.name }) : m.hub_file_download_named({ name: attachment.name }) },
      h('span', { class: 'hub-attach__icon' }, icon(visual.icon)),
      h('span', { class: 'hub-attach__text' },
        h('span', { class: 'hub-attach__name' }, attachment.name),
        h('span', { class: 'hub-attach__meta' }, `${visual.label} · ${formatSize(attachment.size)}${attachment.textChars ? ` · ${m.hub_file_read_by_agents()}` : ''}`)),
      icon(attachment.kind === 'pdf' ? 'bx-link-external' : 'bx-download', 'hub-msg-file__go'));
    card.addEventListener('click', () => void openAttachment(client, attachment).catch((error: unknown) => alert(errorText(error))));
    box.appendChild(card);
  }
  return box;
}
