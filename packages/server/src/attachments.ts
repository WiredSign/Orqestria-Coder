/**
 * Attachments, as in ContentTrail's AI chat and task modal: pictures, PDFs, Word documents and
 * other files a person adds to an Agent Hub message or to a work item.
 *
 * The bytes are stored under <home>/attachments/<id>/<name> as read-only files (0400), so an agent
 * that may write files cannot change them. For the agents, what can be read as
 * text is read once on upload: PDFs with pdftotext (poppler), Word, OpenDocument, PowerPoint and
 * Excel files from their XML, .doc and .rtf with macOS textutil, and plain text files as they are.
 * A prompt lists every file with its path and fences the text as data; images are given to the CLI
 * to look at (Claude Code and Antigravity read them from an allowed folder, Codex gets --image).
 *
 * A file uploaded in the composer is unlinked until its message is sent; one that never is gets
 * swept after a day. Files stay while a message, work item or preview links them (a preview's
 * screenshots, preview.ts, are owned by its report artifact).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { ProjectRegistry } from './projects.ts';
import { data } from './workflow/prompts.ts';

export type AttachmentKind = 'image' | 'pdf' | 'document' | 'text' | 'file';
export type AttachmentOwner = 'chat_message' | 'work_item' | 'preview';

export interface Attachment {
  id: string;
  /** Empty for a file of a New Project discussion, whose project does not exist yet. */
  projectId: string;
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  /** Characters of text read out of the file for the agents; 0 when none could be read. */
  textChars: number;
  createdBy: string;
  createdAt: string;
}

/** What a CLI run needs to reach a file: its path, and the folder to allow reading from. */
export interface AttachmentFile {
  path: string;
  dir: string;
  kind: AttachmentKind;
  mime: string;
  /** false: a picture sent earlier, opened from its path rather than given with the prompt. */
  withPrompt?: boolean;
}

/** ContentTrail's limits: 25 MB for a task attachment, 10 MB for a file in the chat. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Files one chat message may carry. */
export const MAX_MESSAGE_ATTACHMENTS = 10;
export const MAX_WORK_ITEM_ATTACHMENTS = 50;
/** Text kept per file, and what one prompt carries inline (the rest is read from the text file). */
const MAX_STORED_TEXT = 400_000;
const PROMPT_TEXT_PER_FILE = 24_000;
const PROMPT_TEXT_TOTAL = 60_000;
const PENDING_TTL_MS = 24 * 3_600_000;
/** Files of a New Project discussion nobody made a project from; the discussion may stay open for days. */
const INTAKE_TTL_MS = 7 * 24 * 3_600_000;
const EXTRACT_TIMEOUT_MS = 30_000;

const IMAGE_TYPES: Array<{ mime: string; test: (b: Buffer) => boolean }> = [
  { mime: 'image/png', test: (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.length > 6 && /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')) },
  { mime: 'image/webp', test: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];
const DOCUMENT_EXT = new Set(['.docx', '.doc', '.odt', '.rtf', '.pptx', '.xlsx', '.ods', '.odp', '.pages']);
const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.html', '.htm', '.svg', '.log', '.ini', '.toml',
  '.env.example', '.sql', '.sh', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.py', '.rb', '.php', '.go', '.rs', '.java', '.kt',
  '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.vue', '.svelte', '.blade.php', '.diff', '.patch', '.graphql', '.proto',
]);

interface AttachmentRow {
  id: string;
  project_id: string;
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  text_chars: number;
  created_by: string;
  created_at: string;
}

export class AttachmentStore {
  private readonly d: { db: Db; events: EventStore; projects: ProjectRegistry; root: string };
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: AttachmentStore['d']) {
    this.d = deps;
  }

  get root(): string {
    return this.d.root;
  }

  /**
   * Stores an uploaded file and reads its text; with `workItemId` it is attached there at once.
   * `forWorkItem`: a file for a work item still being written (the task limit applies, not the chat's).
   */
  async upload(projectId: string, input: { name: string; mime: string; bytes: Buffer; workItemId?: string; forWorkItem?: boolean }, actor: string): Promise<Attachment> {
    const project = this.d.projects.get(projectId);
    if (project.status !== 'active') throw new DomainError('validation_error', m.srv_chat_project_archived());
    if (input.workItemId) this.checkWorkItem(input.workItemId, projectId);
    const file = await this.store(input, input.workItemId || input.forWorkItem ? MAX_ATTACHMENT_BYTES : MAX_CHAT_ATTACHMENT_BYTES);
    transaction(this.d.db, () => {
      this.d.db.prepare('INSERT INTO attachments (id, project_id, name, mime, size, kind, text_chars, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(file.id, projectId, file.name, file.mime, input.bytes.length, file.kind, file.textChars, actor, now());
      if (input.workItemId) this.attachToWorkItem(input.workItemId, [file.id], actor);
    });
    return this.get(file.id);
  }

  /** A file given in a New Project discussion: it belongs to the discussion until its project is created. */
  async uploadForIntake(intakeId: string, input: { name: string; mime: string; bytes: Buffer }, actor: string): Promise<Attachment> {
    const file = await this.store(input, MAX_CHAT_ATTACHMENT_BYTES);
    this.d.db.prepare('INSERT INTO intake_attachments (id, intake_id, name, mime, size, kind, text_chars, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(file.id, intakeId, file.name, file.mime, input.bytes.length, file.kind, file.textChars, actor, now());
    return this.get(file.id);
  }

  forIntake(intakeId: string): Attachment[] {
    return (this.d.db.prepare("SELECT *, '' AS project_id FROM intake_attachments WHERE intake_id = ? ORDER BY created_at, rowid").all(intakeId) as unknown as AttachmentRow[]).map(toAttachment);
  }

  /** The discussion became a project: the files it was sent are the project's now, under the same ids. */
  moveIntakeToProject(intakeId: string, ids: string[], projectId: string): void {
    transaction(this.d.db, () => {
      for (const id of ids) {
        this.d.db.prepare(`INSERT INTO attachments (id, project_id, name, mime, size, kind, text_chars, created_by, created_at)
          SELECT id, ?, name, mime, size, kind, text_chars, created_by, ? FROM intake_attachments WHERE id = ? AND intake_id = ?`).run(projectId, now(), id, intakeId);
        this.d.db.prepare('DELETE FROM intake_attachments WHERE id = ? AND intake_id = ?').run(id, intakeId);
      }
    });
  }

  /** Checks a file, writes its bytes and reads its text; the caller records whose it is. */
  private async store(input: { name: string; mime: string; bytes: Buffer }, limit: number): Promise<{ id: string; name: string; mime: string; kind: AttachmentKind; textChars: number }> {
    if (!input.bytes.length) throw new DomainError('validation_error', m.srv_chat_file_empty());
    if (input.bytes.length > limit) throw new DomainError('payload_too_large', m.srv_chat_file_too_large({ name: safeName(input.name), size: limit / 1024 / 1024 }));
    // The folder holds the file and its "extracted" text folder, so the name cannot be that.
    const name = safeName(input.name) === 'extracted' ? 'extracted_' : safeName(input.name);
    const { kind, mime } = classify(name, input.mime, input.bytes);
    const id = randomUUID();
    const dir = this.dir(id);
    await mkdir(join(dir, 'extracted'), { recursive: true, mode: 0o700 });
    const path = join(dir, name);
    await writeFile(path, input.bytes, { mode: 0o400 });
    let text = '';
    try {
      text = (await extractText(kind, name, path, input.bytes)).slice(0, MAX_STORED_TEXT);
    } catch {
      text = '';
    }
    if (text && kind !== 'text') await writeFile(this.textPath(id, name), text, { mode: 0o400 });
    return { id, name, mime, kind, textChars: text.length };
  }

  get(id: string): Attachment {
    const row = (this.d.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id)
      ?? this.d.db.prepare("SELECT *, '' AS project_id FROM intake_attachments WHERE id = ?").get(id)) as AttachmentRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_chat_attachment_not_found(), { attachmentId: id });
    return toAttachment(row);
  }

  /** The stored bytes, for the UI's thumbnails, previews and downloads. */
  async content(id: string): Promise<{ attachment: Attachment; bytes: Buffer }> {
    const attachment = this.get(id);
    try {
      return { attachment, bytes: await readFile(join(this.dir(id), attachment.name)) };
    } catch {
      throw new DomainError('not_found', m.srv_chat_attachment_file_missing(), { attachmentId: id });
    }
  }

  extractionInfo(attachment: Attachment) {
    return { available: attachment.textChars > 0, maxSourceChars: MAX_STORED_TEXT, mayBeSourceLimited: attachment.textChars >= MAX_STORED_TEXT };
  }

  /** Returns the stored extraction, with the same ceiling used at upload. Callers authorize the owner link. */
  extractedText(attachment: Attachment): string {
    if (!attachment.textChars) return '';
    const path = attachment.kind === 'text' ? join(this.dir(attachment.id), attachment.name) : this.textPath(attachment.id, attachment.name);
    try { return readFileSync(path, 'utf8').slice(0, attachment.textChars); }
    catch { throw new DomainError('not_found', m.srv_chat_attachment_file_missing(), { attachmentId: attachment.id }); }
  }

  forOwner(type: AttachmentOwner, ownerId: string): Attachment[] {
    return (this.d.db.prepare(`
      SELECT a.* FROM attachments a JOIN attachment_links l ON l.attachment_id = a.id
      WHERE l.owner_type = ? AND l.owner_id = ? ORDER BY l.created_at, a.created_at, a.rowid`).all(type, ownerId) as unknown as AttachmentRow[]).map(toAttachment);
  }

  forKnowledgeDocument(documentId: string): Attachment[] {
    return (this.d.db.prepare(`SELECT a.* FROM attachments a JOIN knowledge_attachments k ON k.attachment_id=a.id
      WHERE k.document_id=? ORDER BY k.created_at, a.rowid`).all(documentId) as unknown as AttachmentRow[]).map(toAttachment);
  }

  /** Knowledge retains the same project-owned bytes after the original chat/task link is removed. */
  attachToKnowledge(documentId: string, attachmentId: string): void {
    const doc = this.d.db.prepare('SELECT project_id FROM knowledge_documents WHERE id=?').get(documentId) as { project_id: string } | undefined;
    if (!doc || this.get(attachmentId).projectId !== doc.project_id) throw new DomainError('not_found', m.srv_chat_attachment_not_found());
    this.d.db.prepare('INSERT OR IGNORE INTO knowledge_attachments(document_id,attachment_id,created_at) VALUES(?,?,?)').run(documentId, attachmentId, now());
  }

  forOwners(type: AttachmentOwner, ownerIds: string[]): Map<string, Attachment[]> {
    const map = new Map<string, Attachment[]>();
    if (!ownerIds.length) return map;
    const rows = this.d.db.prepare(`
      SELECT a.*, l.owner_id AS owner_id FROM attachments a JOIN attachment_links l ON l.attachment_id = a.id
      WHERE l.owner_type = ? AND l.owner_id IN (${ownerIds.map(() => '?').join(', ')}) ORDER BY l.created_at, a.created_at, a.rowid`).all(type, ...ownerIds) as unknown as Array<AttachmentRow & { owner_id: string }>;
    for (const row of rows) map.set(row.owner_id, [...(map.get(row.owner_id) ?? []), toAttachment(row)]);
    return map;
  }

  /**
   * Files from the composer for a new message: they must belong to the project and not be sent
   * yet (each upload goes with one message).
   */
  pending(ids: string[], projectId: string): Attachment[] {
    const unique = [...new Set(ids)];
    if (unique.length > MAX_MESSAGE_ATTACHMENTS) throw new DomainError('validation_error', m.srv_chat_message_attachment_limit({ max: MAX_MESSAGE_ATTACHMENTS }));
    return unique.map((id) => {
      const attachment = this.get(id);
      if (attachment.projectId !== projectId) throw new DomainError('not_found', m.srv_chat_attachment_not_found(), { attachmentId: id });
      if (this.d.db.prepare("SELECT 1 FROM attachment_links WHERE attachment_id = ? AND owner_type = 'chat_message'").get(id)) {
        throw new DomainError('conflict', m.srv_chat_attachment_already_sent({ name: attachment.name }), { attachmentId: id });
      }
      if (attachment.size > MAX_CHAT_ATTACHMENT_BYTES) throw new DomainError('payload_too_large', m.srv_chat_file_too_large({ name: attachment.name, size: MAX_CHAT_ATTACHMENT_BYTES / 1024 / 1024 }));
      return attachment;
    });
  }

  /** Links files to an owner; call it inside the owner's transaction. Links that exist stay. */
  link(ids: string[], type: AttachmentOwner, ownerId: string): void {
    const timestamp = now();
    const insert = this.d.db.prepare('INSERT OR IGNORE INTO attachment_links (attachment_id, owner_type, owner_id, created_at) VALUES (?, ?, ?, ?)');
    for (const id of ids) insert.run(id, type, ownerId, timestamp);
  }

  /** Gives files to a work item (an upload, or a conversation's files when a work item is made from it). */
  attachToWorkItem(workItemId: string, ids: string[], actor: string): void {
    if (!ids.length) return;
    transaction(this.d.db, () => {
      const item = this.d.db.prepare('SELECT project_id FROM work_items WHERE id = ?').get(workItemId) as { project_id: string } | undefined;
      if (!item) throw new DomainError('not_found', m.srv_chat_work_item_not_found(), { workItemId });
      const have = new Set(this.forOwner('work_item', workItemId).map((a) => a.id));
      const fresh = ids.filter((id) => !have.has(id));
      if (have.size + fresh.length > MAX_WORK_ITEM_ATTACHMENTS) throw new DomainError('validation_error', m.srv_chat_work_item_attachment_limit({ max: MAX_WORK_ITEM_ATTACHMENTS }));
      this.link(fresh, 'work_item', workItemId);
      for (const id of fresh) {
        const attachment = this.get(id);
        this.d.events.append({ projectId: item.project_id, type: 'work_item.attachment_added', payload: { workItemId, attachmentId: id, name: attachment.name, kind: attachment.kind }, actor });
      }
    });
  }

  /** Files uploaded for a new work item, given to it once it is created; they must be of its project. */
  adopt(workItemId: string, ids: string[], actor: string): Attachment[] {
    const item = this.d.db.prepare('SELECT project_id FROM work_items WHERE id = ? AND deleted_at IS NULL').get(workItemId) as { project_id: string } | undefined;
    if (!item) throw new DomainError('not_found', m.srv_chat_work_item_not_found(), { workItemId });
    for (const id of ids) {
      if (this.get(id).projectId !== item.project_id) throw new DomainError('not_found', m.srv_chat_attachment_not_found(), { attachmentId: id });
    }
    this.attachToWorkItem(workItemId, [...new Set(ids)], actor);
    return this.forOwner('work_item', workItemId);
  }

  /** Takes a file off a work item; it is deleted once nothing links it any more. */
  async detachFromWorkItem(workItemId: string, attachmentId: string, actor: string): Promise<{ removed: string }> {
    const attachment = this.get(attachmentId);
    transaction(this.d.db, () => {
      const result = this.d.db.prepare("DELETE FROM attachment_links WHERE attachment_id = ? AND owner_type = 'work_item' AND owner_id = ?").run(attachmentId, workItemId);
      if (!result.changes) throw new DomainError('not_found', m.srv_chat_attachment_not_on_work_item(), { workItemId, attachmentId });
      this.d.events.append({ projectId: attachment.projectId, type: 'work_item.attachment_removed', payload: { workItemId, attachmentId, name: attachment.name }, actor });
    });
    await this.deleteIfUnlinked(attachmentId);
    return { removed: attachmentId };
  }

  /** Owners that are gone (a deleted conversation's messages): their files go once nothing else links them. */
  async release(type: AttachmentOwner, ownerIds: string[]): Promise<void> {
    if (!ownerIds.length) return;
    const ids = [...this.forOwners(type, ownerIds).values()].flat().map((a) => a.id);
    this.d.db.prepare(`DELETE FROM attachment_links WHERE owner_type = ? AND owner_id IN (${ownerIds.map(() => '?').join(', ')})`).run(type, ...ownerIds);
    for (const id of new Set(ids)) await this.deleteIfUnlinked(id);
  }

  /** The composer's ×: a file not sent yet is deleted. */
  async discard(id: string): Promise<{ removed: string }> {
    this.get(id);
    if (this.isLinked(id)) {
      throw new DomainError('conflict', m.srv_chat_attachment_in_use());
    }
    await this.deleteIfUnlinked(id);
    return { removed: id };
  }

  /** Where a CLI reads each file. */
  files(attachments: Attachment[]): AttachmentFile[] {
    return attachments.map((a) => ({ path: join(this.dir(a.id), a.name), dir: this.dir(a.id), kind: a.kind, mime: a.mime }));
  }

  /**
   * The prompt section for files: each with its path, and the text read from it fenced as data.
   * `inline` false lists them without their text (files sent earlier in a conversation); `ids` names
   * each one's attachment id beside its path (images agents made, which the image tool takes by id).
   */
  promptBlock(heading: string, attachments: Attachment[], options: { inline?: boolean; ids?: boolean; budget?: { left: number } } = {}): string {
    if (!attachments.length) return '';
    const budget = options.budget ?? { left: PROMPT_TEXT_TOTAL };
    const lines = [heading];
    const texts: string[] = [];
    for (const a of attachments) {
      const path = join(this.dir(a.id), a.name);
      const textFile = a.kind === 'text' ? path : this.textPath(a.id, a.name);
      let line = `- ${a.name} (${KIND_LABEL[a.kind]}, ${formatSize(a.size)}): ${path}`;
      if (options.ids) line += ` (attachment id: ${a.id})`;
      if (a.kind === 'image') line += ' (a picture: open it with your file-reading tool and look at it)';
      else if (a.textChars && a.kind !== 'text') line += `; its text, read out for you: ${textFile}`;
      else if (a.kind === 'pdf' || a.kind === 'document') line += ' (no text could be read out of it; open it with your own tools if you can)';
      lines.push(line);
      if (options.inline === false || !a.textChars || a.kind === 'image' || budget.left <= 0) continue;
      let text = '';
      try {
        text = readFileSync(textFile, 'utf8');
      } catch {
        continue;
      }
      const take = Math.min(PROMPT_TEXT_PER_FILE, budget.left);
      budget.left -= Math.min(text.length, take);
      const cut = text.length > take;
      texts.push(data(`ATTACHMENT ${a.name}${cut ? ` (first ${take} of ${text.length} characters; read the rest from ${textFile})` : ''}`, cut ? `${text.slice(0, take)}…` : text));
    }
    return [...lines, ...texts].join('\n');
  }

  /** Deletes composer uploads nobody sent, and files whose last owner is gone. */
  async sweep(): Promise<number> {
    if (!this.d.db.isOpen) return 0;
    this.d.db.prepare(`DELETE FROM attachment_links WHERE owner_type = 'chat_message' AND owner_id NOT IN (SELECT id FROM chat_messages)`).run();
    this.d.db.prepare(`DELETE FROM attachment_links WHERE owner_type = 'work_item' AND owner_id NOT IN (SELECT id FROM work_items)`).run();
    this.d.db.prepare(`DELETE FROM attachment_links WHERE owner_type = 'preview' AND owner_id NOT IN (SELECT id FROM artifacts)`).run();
    const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
    const stale = this.d.db.prepare(`
      SELECT a.id FROM attachments a WHERE a.created_at < ? AND NOT EXISTS (SELECT 1 FROM attachment_links l WHERE l.attachment_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM moodboard_references r WHERE r.attachment_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM knowledge_attachments k WHERE k.attachment_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM studio_deliveries d WHERE d.pdf_id = a.id OR d.source_id = a.id)`).all(cutoff) as Array<{ id: string }>;
    stale.push(...this.d.db.prepare('SELECT id FROM intake_attachments WHERE created_at < ?').all(new Date(Date.now() - INTAKE_TTL_MS).toISOString()) as Array<{ id: string }>);
    for (const { id } of stale) await this.deleteIfUnlinked(id);
    return stale.length;
  }

  /** Sweeps now and then every few hours (the server starts it; commands and tests do not). */
  start(): void {
    void this.sweep().catch(() => undefined);
    this.sweepTimer = setInterval(() => void this.sweep().catch(() => undefined), 6 * 3_600_000);
    this.sweepTimer.unref();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
  }

  private checkWorkItem(workItemId: string, projectId: string): void {
    const item = this.d.db.prepare('SELECT project_id FROM work_items WHERE id = ? AND deleted_at IS NULL').get(workItemId) as { project_id: string } | undefined;
    if (!item || item.project_id !== projectId) throw new DomainError('not_found', m.srv_chat_work_item_not_found(), { workItemId });
  }

  private async deleteIfUnlinked(id: string): Promise<void> {
    if (this.isLinked(id)) return;
    this.d.db.prepare('DELETE FROM attachments WHERE id = ?').run(id);
    this.d.db.prepare('DELETE FROM intake_attachments WHERE id = ?').run(id);
    await rm(this.dir(id), { recursive: true, force: true });
  }

  /** Knowledge, archived moodboards and immutable deliveries retain their historical bytes too. */
  private isLinked(id: string): boolean {
    return Boolean(this.d.db.prepare('SELECT 1 FROM attachment_links WHERE attachment_id = ? UNION ALL SELECT 1 FROM moodboard_references WHERE attachment_id = ? UNION ALL SELECT 1 FROM studio_deliveries WHERE pdf_id = ? OR source_id = ? UNION ALL SELECT 1 FROM knowledge_attachments WHERE attachment_id = ? LIMIT 1').get(id, id, id, id, id));
  }

  private dir(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new DomainError('validation_error', m.srv_chat_invalid_attachment_id());
    return join(this.d.root, id);
  }

  private textPath(id: string, name: string): string {
    return join(this.dir(id), 'extracted', `${name}.txt`);
  }
}

const KIND_LABEL: Record<AttachmentKind, string> = { image: 'image', pdf: 'PDF', document: 'document', text: 'text file', file: 'file' };

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A file name that is safe as one path segment: no folders, control characters or leading dots. */
export function safeName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.normalize('NFC').replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_').replace(/^[.\s]+/, '').trim().slice(0, 180);
  return clean || 'file';
}

/** The kind by the bytes for images and PDFs (never by the name alone), else by the name. */
export function classify(name: string, mime: string, bytes: Buffer): { kind: AttachmentKind; mime: string } {
  const image = IMAGE_TYPES.find((t) => t.test(bytes));
  if (image) return { kind: 'image', mime: image.mime };
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return { kind: 'pdf', mime: 'application/pdf' };
  const lower = name.toLowerCase();
  const ext = extname(lower);
  const declared = /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime.toLowerCase() : 'application/octet-stream';
  if (DOCUMENT_EXT.has(ext)) return { kind: 'document', mime: declared };
  const textual = TEXT_EXT.has(ext) || [...TEXT_EXT].some((e) => lower.endsWith(e)) || declared.startsWith('text/') || /\/(json|xml|yaml|x-yaml|javascript|typescript)$/.test(declared);
  if (textual && looksLikeText(bytes)) return { kind: 'text', mime: declared.startsWith('text/') ? declared : 'text/plain' };
  return { kind: 'file', mime: declared };
}

function looksLikeText(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.length > 2 * 1024 * 1024 ? bytes.subarray(0, 2 * 1024 * 1024 - 4) : bytes);
    return true;
  } catch {
    // A cut in the middle of a character at the 2 MiB mark is fine; anything else is not UTF-8.
    return false;
  }
}

/** The text of a file for the agents; '' when none can be read. */
export async function extractText(kind: AttachmentKind, name: string, path: string, bytes: Buffer): Promise<string> {
  if (kind === 'text') return bytes.toString('utf8');
  if (kind === 'pdf') return normalize(await run('pdftotext', ['-enc', 'UTF-8', '-layout', '-q', path, '-']));
  if (kind !== 'document') return '';
  const ext = extname(name.toLowerCase());
  let text = '';
  try {
    text = officeText(ext, bytes);
  } catch {
    text = '';
  }
  // .doc, .rtf and anything the XML reader could not open: macOS converts them itself.
  if (!text.trim() && process.platform === 'darwin' && ['.doc', '.docx', '.rtf', '.odt'].includes(ext)) {
    text = await run('textutil', ['-convert', 'txt', '-stdout', path]);
  }
  return normalize(text);
}

/** Text from the XML inside an Office Open XML or OpenDocument file. */
export function officeText(ext: string, bytes: Buffer): string {
  const zip = readZip(bytes);
  const xml = (name: string) => zip.read(name)?.toString('utf8') ?? '';
  if (ext === '.docx') {
    const parts = ['word/document.xml', ...zip.names.filter((n) => /^word\/(footnotes|endnotes)\.xml$/.test(n))];
    return parts.map((p) => xmlText(xml(p), { para: /<\/w:p>/g, tab: /<w:tab\/>/g, br: /<w:br[^>]*\/>/g, cell: /<\/w:tc>/g })).join('\n\n');
  }
  if (ext === '.pptx') {
    const slides = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
    return slides.map((s, i) => `--- Slide ${i + 1} ---\n${xmlText(xml(s), { para: /<\/a:p>/g, br: /<a:br[^>]*\/>/g })}`).join('\n\n');
  }
  if (ext === '.xlsx') {
    const strings = [...xml('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1]!, {}).trim()).filter(Boolean);
    return strings.join('\n');
  }
  if (ext === '.odt' || ext === '.odp' || ext === '.ods') {
    return xmlText(xml('content.xml'), { para: /<\/text:(p|h)>/g, tab: /<text:tab\/>/g, br: /<text:line-break\/>/g, cell: /<\/table:table-cell>/g });
  }
  return '';
}

function xmlText(xml: string, marks: { para?: RegExp; tab?: RegExp; br?: RegExp; cell?: RegExp }): string {
  let text = xml;
  if (marks.para) text = text.replace(marks.para, '\n');
  if (marks.cell) text = text.replace(marks.cell, '\t');
  if (marks.tab) text = text.replace(marks.tab, '\t');
  if (marks.br) text = text.replace(marks.br, '\n');
  return decodeEntities(text.replace(/<[^>]+>/g, ''));
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()] ?? '';
  });
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\f/g, '\n\n').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

/** A minimal ZIP reader (stored and deflated entries), enough for Office files. */
function readZip(bytes: Buffer): { names: string[]; read: (name: string) => Buffer | null } {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip file');
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const entries = new Map<string, { method: number; compressed: number; size: number; local: number }>();
  for (let i = 0; i < count && at + 46 <= bytes.length; i++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) break;
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extra = bytes.readUInt16LE(at + 30);
    const comment = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    entries.set(bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8'), { method, compressed, size, local });
    at += 46 + nameLength + extra + comment;
  }
  return {
    names: [...entries.keys()],
    read(name) {
      const entry = entries.get(name);
      if (!entry || bytes.readUInt32LE(entry.local) !== 0x04034b50) return null;
      const start = entry.local + 30 + bytes.readUInt16LE(entry.local + 26) + bytes.readUInt16LE(entry.local + 28);
      const raw = bytes.subarray(start, start + entry.compressed);
      if (entry.method === 0) return raw;
      // A bound on the output: a small file must not unpack into gigabytes.
      if (entry.method === 8) return inflateRawSync(raw, { maxOutputLength: 64 * 1024 * 1024 });
      return null;
    },
  };
}

/** Runs a converter; '' when it is not installed, fails or takes too long. */
function run(binary: string, args: string[]): Promise<string> {
  const candidates = [binary, `/opt/homebrew/bin/${binary}`, `/usr/local/bin/${binary}`, `/usr/bin/${binary}`];
  return new Promise((resolve) => {
    const attempt = (i: number) => {
      if (i >= candidates.length) return resolve('');
      execFile(candidates[i]!, args, { timeout: EXTRACT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') return attempt(i + 1);
        resolve(error ? '' : stdout);
      });
    };
    attempt(0);
  });
}

function toAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    kind: row.kind,
    textChars: row.text_chars,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
