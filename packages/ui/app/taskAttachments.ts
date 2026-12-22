/**
 * A work item's attachments, as ContentTrail's task modal shows them (task-board/index.blade.php:
 * the Attachments tab with its count badge, the dashed "click or drag files here" dropzone, the
 * uploading row, and "Attached files" as one row card per file with its thumbnail, size, uploader,
 * date, download and delete). Several files can be picked or dropped at once. The agents working
 * on the item get every file: pictures to look at and the text of PDFs and documents.
 *
 * While a new work item is being written the files upload first and are given to it once it is
 * created (ContentTrail's create form took them with the form).
 */
import { m } from '@orqestria/i18n';
import type { Attachment, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { confirmAction } from '../src/render/confirmDialog';
import { attachmentImage, downloadAttachment, errorText, fileVisual, formatSize, MAX_TASK_FILE_BYTES, openAttachment, trackFileDrag } from './attachments';

export interface TaskAttachmentsOptions {
  client: OrqestriaClient;
  /** The number of files changed (the tab's badge). */
  onCount: (count: number) => void;
}

export class TaskAttachments {
  readonly el: HTMLElement;
  private readonly o: TaskAttachmentsOptions;
  private readonly input: HTMLInputElement;
  private readonly dropzone: HTMLLabelElement;
  private readonly uploadingRow: HTMLElement;
  private readonly section: HTMLElement;
  private readonly list: HTMLElement;
  private readonly error: HTMLElement;
  private target: { projectId: string; workItemId: string | null } | null = null;
  private items: Attachment[] = [];
  private uploading = 0;
  private loadToken = 0;

  constructor(options: TaskAttachmentsOptions) {
    this.o = options;
    this.input = h('input', { type: 'file', multiple: true, hidden: true, id: 'td-attachment-input' });
    this.input.addEventListener('change', () => {
      if (this.input.files?.length) void this.add(Array.from(this.input.files));
      this.input.value = '';
    });
    this.dropzone = h('label', { class: 'td-attach__drop', for: 'td-attachment-input' },
      h('span', { class: 'td-attach__drop-icon' }, icon('bx-cloud-upload')),
      h('span', { class: 'td-attach__drop-title' }, m.task_attachments_drop_title()),
      h('span', { class: 'td-attach__drop-hint' }, m.task_attachments_drop_hint()),
      this.input);
    this.dropzone.tabIndex = 0;
    this.dropzone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.input.click();
      }
    });
    trackFileDrag(this.dropzone, {
      onDragging: (dragging) => this.dropzone.classList.toggle('is-dragging', dragging),
      onDrop: (files, event) => {
        // The modal-wide drop handler would add them again.
        event.stopPropagation();
        void this.add(files);
      },
    });
    this.uploadingRow = h('div', { class: 'td-attach__uploading', role: 'status', hidden: true });
    this.error = h('p', { class: 'cai-error td-attach__error', role: 'alert', hidden: true });
    this.list = h('div', { class: 'td-attach__list', role: 'list' });
    this.section = h('div', { class: 'td-attach__section', hidden: true },
      h('div', { class: 'td-attach__heading' }, icon('bx-paperclip'), m.task_attachments_heading()),
      this.list);
    this.el = h('div', { class: 'td-attach' }, h('div', { class: 'td-attach__upload' }, this.dropzone, this.uploadingRow, this.error), this.section);
  }

  /** The work item shown, or a new one being written (workItemId null). */
  setTarget(projectId: string, workItemId: string | null): void {
    if (this.target?.projectId === projectId && this.target.workItemId === workItemId) return;
    this.target = { projectId, workItemId };
    this.items = [];
    this.uploading = 0;
    this.error.hidden = true;
    this.render();
  }

  /** Loads the list again (the modal opened, or another tab or an agent changed it). */
  async load(): Promise<void> {
    const target = this.target;
    if (!target?.workItemId) return;
    const token = ++this.loadToken;
    try {
      const items = await this.o.client.workItemAttachments(target.workItemId);
      if (token !== this.loadToken || this.target !== target) return;
      this.items = items;
      this.render();
    } catch {
      // An older runtime has no attachments; the panel stays empty.
    }
  }

  /** The files uploaded for a new work item, to give it once it is created. */
  draftIds(): string[] {
    return this.target && !this.target.workItemId ? this.items.map((a) => a.id) : [];
  }

  busy(): boolean {
    return this.uploading > 0;
  }

  /** A file in the list (the lightbox of a picture shown in the description or a comment). */
  find(id: string): Attachment | undefined {
    return this.items.find((a) => a.id === id);
  }

  /** All files currently in the list. */
  all(): readonly Attachment[] {
    return this.items;
  }

  /**
   * Uploads one picture pasted or dropped into the description or a comment and lists it here,
   * as ContentTrail's inline image upload added it to the task's attachments.
   */
  async upload(file: File): Promise<Attachment> {
    const target = this.target;
    if (!target) throw new Error(m.task_attachments_no_target());
    if (file.size > MAX_TASK_FILE_BYTES) throw new Error(m.task_attachments_too_large({ name: file.name }));
    if (!file.size) throw new Error(m.task_attachments_empty_file({ name: file.name }));
    this.uploading++;
    this.render();
    try {
      const attachment = await this.o.client.uploadAttachment(target.projectId, file, target.workItemId ? { workItemId: target.workItemId } : { forWorkItem: true });
      if (this.target !== target) {
        if (!target.workItemId) void this.o.client.discardAttachment(attachment.id).catch(() => undefined);
        throw new Error(m.task_attachments_closed());
      }
      if (!this.items.some((a) => a.id === attachment.id)) this.items.push(attachment);
      return attachment;
    } finally {
      if (this.target === target) this.uploading--;
      this.render();
    }
  }

  /** The draft was closed without creating it: its uploads are deleted. */
  discardDraft(): void {
    for (const id of this.draftIds()) void this.o.client.discardAttachment(id).catch(() => undefined);
    this.items = [];
    this.render();
  }

  async add(files: File[]): Promise<void> {
    const target = this.target;
    if (!target || !files.length) return;
    const problems: string[] = [];
    const fitting = files.filter((file) => {
      if (file.size > MAX_TASK_FILE_BYTES) problems.push(m.task_attachments_too_large({ name: file.name }));
      else if (!file.size) problems.push(m.task_attachments_empty_file({ name: file.name }));
      else return true;
      return false;
    });
    this.uploading += fitting.length;
    this.render();
    // One after the other, as ContentTrail's chat does.
    for (const file of fitting) {
      try {
        const attachment = await this.o.client.uploadAttachment(target.projectId, file, target.workItemId ? { workItemId: target.workItemId } : { forWorkItem: true });
        if (this.target !== target) {
          if (!target.workItemId) void this.o.client.discardAttachment(attachment.id).catch(() => undefined);
          continue;
        }
        if (!this.items.some((a) => a.id === attachment.id)) this.items.push(attachment);
      } catch (error) {
        problems.push(m.task_attachments_upload_failed({ name: file.name, reason: errorText(error) }));
      } finally {
        if (this.target === target) this.uploading--;
        this.render();
      }
    }
    this.error.hidden = !problems.length;
    this.error.textContent = problems.join('. ');
  }

  private async remove(attachment: Attachment): Promise<void> {
    const target = this.target;
    if (!target) return;
    const result = await confirmAction({
      tone: 'delete',
      title: m.task_attachments_delete_title(),
      body: m.task_attachments_delete_body({ name: attachment.name }),
      confirmLabel: m.common_delete(),
      busyLabel: m.common_deleting(),
      cancelLabel: m.common_cancel(),
      action: async () => {
        try {
          if (target.workItemId) await this.o.client.removeWorkItemAttachment(target.workItemId, attachment.id);
          else await this.o.client.discardAttachment(attachment.id);
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: errorText(error) };
        }
      },
    });
    if (!result?.ok || this.target !== target) return;
    this.items = this.items.filter((a) => a.id !== attachment.id);
    this.render();
  }

  private render(): void {
    this.uploadingRow.hidden = this.uploading === 0;
    this.uploadingRow.replaceChildren(icon('bx-loader-alt', 'bx-spin'), h('span', {}, this.uploading > 1 ? m.task_attachments_uploading_many({ count: this.uploading }) : m.task_attachments_uploading()));
    this.section.hidden = !this.items.length;
    this.list.replaceChildren(...this.items.map((a) => this.row(a)));
    this.o.onCount(this.items.length);
  }

  /** ContentTrail's renderUserAttachments row. */
  private row(attachment: Attachment): HTMLElement {
    const visual = fileVisual(attachment.name, attachment.kind, attachment.mime);
    const thumb = attachment.kind === 'image'
      ? h('button', { type: 'button', class: 'td-attach__thumb', 'aria-label': m.task_attachments_show({ name: attachment.name }) }, attachmentImage(this.o.client, attachment, 'td-attach__img'))
      : h('button', { type: 'button', class: 'td-attach__thumb td-attach__thumb--file', 'data-tone': visual.tone, 'aria-label': m.task_attachments_open({ name: attachment.name }) }, icon(visual.icon));
    const name = h('button', { type: 'button', class: 'td-attach__name', title: attachment.name }, attachment.name);
    const open = () => void openAttachment(this.o.client, attachment, this.items).catch((error: unknown) => alert(errorText(error)));
    thumb.addEventListener('click', open);
    name.addEventListener('click', open);
    // The Preview phase's pictures of the running app (taskScreenshots.ts) are Orqestria's.
    const by = attachment.createdBy === 'orchestrator' && attachment.kind === 'image' ? m.task_attachments_by_orqestria() : attachment.createdBy;
    const meta: string[] = [formatSize(attachment.size), by, formatDate(attachment.createdAt)];
    const download = h('button', { type: 'button', class: 'td-attach__btn', title: m.common_download(), 'aria-label': m.task_attachments_download({ name: attachment.name }) }, icon('bx-download'));
    download.addEventListener('click', () => void downloadAttachment(this.o.client, attachment).catch((error: unknown) => alert(errorText(error))));
    const del = h('button', { type: 'button', class: 'td-attach__btn td-attach__btn--delete', title: m.common_delete(), 'aria-label': m.task_attachments_delete({ name: attachment.name }) }, icon('bx-trash'));
    del.addEventListener('click', () => void this.remove(attachment));
    return h('div', { class: 'td-attach__row', role: 'listitem' },
      h('div', { class: 'td-attach__main' },
        thumb,
        h('div', { class: 'td-attach__info' },
          name,
          h('div', { class: 'td-attach__meta' },
            ...meta.flatMap((part, i) => (i ? [h('span', { 'aria-hidden': 'true' }, '•'), h('span', {}, part)] : [h('span', {}, part)])),
            attachment.textChars ? h('span', { class: 'td-attach__read', title: m.task_attachments_text_read_hint() }, icon('bx-check'), m.task_attachments_text_read()) : null))),
      h('div', { class: 'td-attach__actions' }, download, del));
  }
}

/** ContentTrail's "Y.m.d H:i". */
function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
