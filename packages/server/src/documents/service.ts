/** Owned documents, immutable revisions and scoped delivery. Agents make the design decisions. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';
import { MAX_ATTACHMENT_BYTES, type Attachment, type AttachmentStore } from '../attachments.ts';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { ImageRunContext, ImageService } from '../images/service.ts';
import type { RoadmapRunScope } from '../roadmap/agentMcp.ts';
import type { RunMcp } from '../execution/backend.ts';
import type { AssignedServer } from '../mcp.ts';
import type { AntigravityRunServer } from '../publish/ssh/agyDefinitions.ts';
import { KeyedMutex } from '../locks.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { fileArchive } from '../moodboard/archive.ts';
import type { SettingsStore } from '../settings.ts';
import { findChrome } from '../preview.ts';
import { imageMime } from '../images/engine.ts';
import { COMPILER_VERSION, DOCUMENT_ASSETS, compileDocument, compilerAvailable, validateDocument, validDocumentPath, type CompilerDiagnostic } from './engine.ts';
import { inspectPdf, type PdfPage } from './inspect.ts';
import { DOCUMENTS_MCP_PATH, DOCUMENTS_NAME, DOCUMENTS_TOKEN_ENV, DOCUMENT_TOOL, DOCUMENT_PROMPT, documentSchema, documentTools, type DocumentRequest, type RenderRequest } from './tools.ts';
import { documentHelp } from './help.ts';

export interface DocumentsView { enabled: boolean; state: 'ready' | 'resources_missing' | 'preview_unavailable'; engine: string }
export interface DocumentContext extends ImageRunContext { readOnly: boolean }
export interface DocumentDeps {
  db: Db; settings: SettingsStore; events: EventStore; attachments: AttachmentStore; images: ImageService; knowledge: KnowledgeStore; root: string;
  previewEndpoint?: () => Promise<string>; previewAvailable?: () => boolean;
}
interface Session { ctx: DocumentContext; seen: Set<string>; attachments: Set<string>; expires: number; abort: AbortController }
interface DocumentRow { id: string; project_id: string; owner_type: string; owner_id: string; title: string; revision: number }
interface AssetRow { id: string; project_id: string; owner_type: string; owner_id: string; name: string; mime: string; hash: string; origin: string }
interface Manifest {
  documentId: string; revision: number; title: string; entry: string; files: string[]; assets: Record<string, { id: string; hash: string }>;
  sourceHash: string; compiler: string; resourcesHash: string; createdAt: string; requirements?: RenderRequest['requirements'];
  checks: Record<'compile' | 'pdf' | 'preview' | 'assets' | 'requiredText' | 'layout', 'pass' | 'fail' | 'not_run' | 'unsupported'>;
  missingText: string[]; diagnostics: CompilerDiagnostic[]; previewError?: string; pages: Array<Omit<PdfPage, 'png'>>;
}
export interface DocumentAccess {
  server: AssignedServer; claude: Record<string, unknown>; codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: { servers: Record<string, AntigravityRunServer> }; scopedExternalOperations: boolean; release(): void;
}
const invalid = () => new DomainError('validation_error', m.srv_documents_invalid());
const denied = () => new DomainError('unauthorized', m.srv_documents_access());
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const normalize = (text: string) => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
function ownerOf(ctx: DocumentContext): [string, string] { return ctx.owner.type === 'work_item' ? ['work_item', ctx.owner.workItemId] : ['conversation', ctx.owner.conversationId]; }

export class DocumentService {
  private readonly d: DocumentDeps;
  private readonly sessions = new Map<string, Session>();
  private readonly locks = new KeyedMutex();
  private port: number | null = null;
  constructor(deps: DocumentDeps) { this.d = deps; }
  view(): DocumentsView {
    return { enabled: this.d.settings.get('documents.enabled'), state: !compilerAvailable() ? 'resources_missing' : !findChrome() && !this.d.previewAvailable?.() ? 'preview_unavailable' : 'ready', engine: COMPILER_VERSION };
  }
  update(enabled: boolean, actor: string): DocumentsView {
    this.d.settings.update({ 'documents.enabled': enabled }, actor);
    if (!enabled) this.close();
    this.d.events.append({ projectId: null, type: 'documents.changed', payload: { enabled }, actor });
    return this.view();
  }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['claude-code', 'codex', 'antigravity'].includes(provider) && this.view().enabled && compilerAvailable(); }
  listening(port: number): void { this.port = port; }
  close(): void { for (const session of this.sessions.values()) session.abort.abort(); this.sessions.clear(); }
  mint(ctx: DocumentContext): { token: string; release(): void } {
    this.checkOwner(ctx);
    for (const [token, session] of this.sessions) if (session.expires < Date.now()) { session.abort.abort(); this.sessions.delete(token); }
    const token = randomBytes(32).toString('base64url');
    const session: Session = { ctx: Object.freeze({ ...ctx, owner: Object.freeze({ ...ctx.owner }) }), seen: new Set(), attachments: new Set(), expires: Date.now() + 12 * 3600_000, abort: new AbortController() };
    this.sessions.set(token, session);
    return { token, release: () => { session.abort.abort(); this.sessions.delete(token); } };
  }
  contextFor(token: string): DocumentContext | null { try { return this.session(token).ctx; } catch { return null; } }
  tools(token: string) { return documentTools(this.session(token).ctx.readOnly); }
  runAccess(agent: Agent, projectId: string, cwd: string, scope: RoadmapRunScope): DocumentAccess | null {
    if (!this.port || !this.availableFor(agent.provider)) return null;
    const readOnly = scope.roadmap?.role === 'reviewer';
    const minted = this.mint({ projectId, cwd, agentId: agent.id, agentName: agent.name, mode: scope.mode, owner: scope.owner, readOnly });
    const signal = scope.roadmap?.signal ?? scope.designChat?.signal;
    if (signal?.aborted) { minted.release(); return null; }
    signal?.addEventListener('abort', minted.release, { once: true });
    const url = `http://127.0.0.1:${this.port}${DOCUMENTS_MCP_PATH}`;
    const tools = [DOCUMENT_TOOL];
    return {
      server: { name: DOCUMENTS_NAME, builtin: true, tools, instruction: readOnly ? 'Review PDF documents using document_studio help and inspect. This reviewer cannot edit or deliver documents.' : DOCUMENT_PROMPT },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${minted.token}` }, timeout: 660_000 }, // i18n-ignore: HTTP header
      codex: { define: { [DOCUMENTS_NAME]: { url, bearerTokenEnvVar: DOCUMENTS_TOKEN_ENV, toolTimeoutSec: 660, ...(!readOnly ? { approveTools: tools } : {}) } }, env: { [DOCUMENTS_TOKEN_ENV]: minted.token } },
      antigravity: { servers: { [DOCUMENTS_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${minted.token}` } }, tools } } }, // i18n-ignore: HTTP header
      scopedExternalOperations: scope.mode === 'read_only' && !readOnly,
      release: () => { signal?.removeEventListener('abort', minted.release); minted.release(); },
    };
  }
  private session(token: string): Session {
    const session = this.sessions.get(token);
    if (!session || session.abort.signal.aborted || session.expires < Date.now() || !this.d.settings.get('documents.enabled')) throw denied();
    this.checkOwner(session.ctx); return session;
  }
  private checkOwner(ctx: DocumentContext): void {
    const project = this.d.db.prepare('SELECT status FROM projects WHERE id=?').get(ctx.projectId) as { status: string } | undefined;
    if (project?.status !== 'active') throw denied();
    const owner = ctx.owner;
    const alive = owner.type === 'work_item'
      ? this.d.db.prepare('SELECT 1 FROM work_items WHERE id=? AND project_id=? AND deleted_at IS NULL').get(owner.workItemId, ctx.projectId)
      : this.d.db.prepare('SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=? AND c.id=? AND c.project_id=?').get(owner.messageId, owner.conversationId, ctx.projectId);
    if (!alive) throw denied();
  }
  private owned(ctx: DocumentContext, row: { project_id: string; owner_type: string; owner_id: string } | undefined): void {
    const [type, id] = ownerOf(ctx);
    if (!row || row.project_id !== ctx.projectId || row.owner_type !== type || row.owner_id !== id) throw denied();
  }
  private document(ctx: DocumentContext, id: string): DocumentRow {
    const row = this.d.db.prepare('SELECT * FROM studio_documents WHERE id=?').get(id) as DocumentRow | undefined;
    this.owned(ctx, row); return row!;
  }
  private revision(ctx: DocumentContext, id: string, revision: number): { manifest: Manifest; folder: string } {
    this.document(ctx, id);
    const row = this.d.db.prepare('SELECT manifest,folder FROM studio_revisions WHERE document_id=? AND revision=?').get(id, revision) as { manifest: string; folder: string } | undefined;
    if (!row) throw new DomainError('conflict', m.srv_documents_revision());
    return { manifest: JSON.parse(row.manifest) as Manifest, folder: join(this.d.root, 'revisions', row.folder) };
  }
  /** Strict action validation at the JSON tool boundary. */
  async call(token: string, input: unknown): Promise<Record<string, any>> {
    const session = this.session(token);
    const parsed = documentSchema.safeParse(input); if (!parsed.success) throw invalid();
    const request = parsed.data;
    if (session.ctx.readOnly && !['help', 'inspect'].includes(request.action)) throw denied();
    if (request.action === 'help') {
      const [type, id] = ownerOf(session.ctx);
      const shared = this.d.db.prepare(`SELECT a.id FROM attachments a JOIN knowledge_attachments k ON k.attachment_id=a.id
        JOIN knowledge_documents d ON d.id=k.document_id WHERE d.project_id=? AND a.project_id=? AND a.kind='pdf' ORDER BY k.created_at DESC LIMIT 51`).all(session.ctx.projectId, session.ctx.projectId) as Array<{ id: string }>;
      const imported = this.d.db.prepare('SELECT attachment_id AS id FROM studio_pdf_imports WHERE project_id=? AND owner_type=? AND owner_id=? ORDER BY rowid DESC LIMIT 51').all(session.ctx.projectId, type, id) as Array<{ id: string }>;
      const ids = new Set([...this.visible(session.ctx).filter(a => a.kind === 'pdf').map(a => a.id), ...session.attachments, ...imported.map(a => a.id), ...shared.map(a => a.id)]);
      const pdfs = [...ids].filter(id => this.d.db.prepare('SELECT 1 FROM attachments WHERE id=?').get(id));
      return { ...documentHelp(request.topic), documents: this.d.db.prepare('SELECT id AS documentId,title,revision FROM studio_documents WHERE project_id=? AND owner_type=? AND owner_id=? ORDER BY created_at DESC LIMIT 30').all(session.ctx.projectId, type, id), pdfs: pdfs.slice(0, 50).map(id => this.d.attachments.get(id)), pdfsTruncated: pdfs.length > 50, state: this.view() };
    }
    if (request.action === 'inspect') return this.inspect(token, request);
    const key = `${session.ctx.projectId}:${ownerOf(session.ctx).join(':')}`;
    if (this.locks.isLocked(key)) throw new DomainError('conflict', m.srv_documents_busy());
    return this.locks.run(key, async () => {
      this.session(token);
      if (request.action === 'asset') return this.asset(token, request);
      if (request.action === 'render') return this.render(token, request);
      if (request.action === 'attach') return this.attach(token, request);
      return this.deliver(token, request);
    });
  }
  private visible(ctx: DocumentContext): Attachment[] {
    let files: Attachment[] = [];
    if (ctx.owner.type === 'work_item') {
      let id: string | null = ctx.owner.workItemId;
      for (let depth = 0; id && depth < 5; depth++) {
        files.push(...this.d.attachments.forOwner('work_item', id));
        id = (this.d.db.prepare('SELECT parent_id FROM work_items WHERE id=?').get(id) as { parent_id: string | null } | undefined)?.parent_id ?? null;
      }
    } else {
      const ids = (this.d.db.prepare('SELECT id FROM chat_messages WHERE conversation_id=?').all(ctx.owner.conversationId) as Array<{ id: string }>).map(row => row.id);
      files = [...this.d.attachments.forOwners('chat_message', ids).values()].flat();
    }
    return files.filter(file => file.projectId === ctx.projectId);
  }
  private async projectFile(ctx: DocumentContext, input: string, limit: number): Promise<{ bytes: Buffer; rel: string }> {
    const root = await realpath(ctx.cwd);
    const path = await realpath(isAbsolute(input) ? input : join(root, input)).catch(() => { throw denied(); });
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw denied();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat(); if (!info.isFile() || info.size > limit) throw invalid();
      // Bound the read too: a concurrently growing project file must not allocate without limit.
      const bytes = Buffer.alloc(Math.min(info.size + 1, limit + 1));
      let length = 0;
      while (length < bytes.length) {
        const result = await file.read(bytes, length, bytes.length - length, null);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (!length || length > info.size || length > limit) throw invalid();
      return { bytes: bytes.subarray(0, length), rel };
    } finally { await file.close(); }
  }

  private async attach(token: string, request: Extract<DocumentRequest, { action: 'attach' }>) {
    const session = this.session(token); const { ctx } = session; const target = request.target;
    if ([request.attachmentId, request.path].filter(value => value !== undefined).length !== 1) throw invalid();
    const checkTarget = () => {
      if (target.type === 'chat' && ctx.owner.type !== 'chat_reply') throw denied();
      if (target.type === 'work_item' && !this.d.db.prepare('SELECT 1 FROM work_items WHERE id=? AND project_id=? AND deleted_at IS NULL').get(target.workItemId, ctx.projectId)) throw denied();
    };
    checkTarget();
    const [ownerType, ownerId] = ownerOf(ctx);
    let imported: { hash: string; name: string } | undefined;
    let attachment: Attachment;
    if (request.path !== undefined) {
      const { bytes, rel } = await this.projectFile(ctx, request.path, MAX_ATTACHMENT_BYTES); this.session(token);
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw invalid();
      const name = basename(rel);
      imported = { hash: hash(bytes), name: /\.pdf$/i.test(name) ? name : `${name}.pdf` };
      const previous = this.d.db.prepare('SELECT attachment_id FROM studio_pdf_imports WHERE project_id=? AND owner_type=? AND owner_id=? AND hash=? AND name=?').get(ctx.projectId, ownerType, ownerId, imported.hash, imported.name) as { attachment_id: string } | undefined;
      attachment = previous ? this.d.attachments.get(previous.attachment_id) : await this.d.attachments.upload(ctx.projectId, { name: imported.name, mime: 'application/pdf', bytes, forWorkItem: true }, ctx.agentName);
    } else {
      const id = request.attachmentId!;
      const shared = this.d.db.prepare(`SELECT 1 FROM knowledge_attachments k JOIN knowledge_documents d ON d.id=k.document_id
        WHERE k.attachment_id=? AND d.project_id=?`).get(id, ctx.projectId);
      const ownedImport = this.d.db.prepare('SELECT 1 FROM studio_pdf_imports WHERE project_id=? AND owner_type=? AND owner_id=? AND attachment_id=?').get(ctx.projectId, ownerType, ownerId, id);
      if (!session.attachments.has(id) && !shared && !ownedImport && !this.visible(ctx).some(a => a.id === id)) throw denied();
      attachment = this.d.attachments.get(id);
      if (attachment.projectId !== ctx.projectId) throw denied();
      if (attachment.kind !== 'pdf') throw invalid();
      const { bytes } = await this.d.attachments.content(id);
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw invalid();
    }
    this.session(token);
    const result = transaction(this.d.db, () => {
      checkTarget();
      // The run owner and content digest make a lost-response retry safe, even with a new token.
      if (imported) this.d.db.prepare('INSERT OR IGNORE INTO studio_pdf_imports(project_id,owner_type,owner_id,hash,name,attachment_id) VALUES(?,?,?,?,?,?)').run(ctx.projectId, ownerType, ownerId, imported.hash, imported.name, attachment.id);
      let knowledgeDocument;
      if (target.type === 'knowledge') {
        const canonicalKey = `pdf:${attachment.id}`;
        const existing = this.d.db.prepare('SELECT id FROM knowledge_documents WHERE project_id=? AND canonical_key=?').get(ctx.projectId, canonicalKey) as { id: string } | undefined;
        // Publication is idempotent. A retry must not replace subsequent human edits or create a proposal.
        knowledgeDocument = existing ? this.d.knowledge.getDocument(existing.id) : this.d.knowledge.writeRevision({
          projectId: ctx.projectId, canonicalKey, docType: 'note', title: target.title ?? attachment.name, content: target.summary,
          provenance: { source: DOCUMENT_TOOL, attachmentId: attachment.id, agentId: ctx.agentId, agentName: ctx.agentName, ...ctx.owner },
          actor: ctx.agentName, ...(ctx.owner.type === 'work_item' ? { workItemId: ctx.owner.workItemId } : {}),
        }).document;
        this.d.attachments.attachToKnowledge(knowledgeDocument.id, attachment.id);
      } else if (target.type === 'work_item') this.d.attachments.adopt(target.workItemId, [attachment.id], ctx.agentName);
      else if (ctx.owner.type === 'chat_reply') this.d.attachments.link([attachment.id], 'chat_message', ctx.owner.messageId);
      this.d.events.append({ projectId: ctx.projectId, type: 'documents.attached', payload: { ...ctx.owner, target, attachmentId: attachment.id, ...(knowledgeDocument ? { knowledgeDocumentId: knowledgeDocument.id } : {}), agentName: ctx.agentName }, actor: ctx.agentName });
      return { attachment, target, ...(knowledgeDocument ? { knowledgeDocument } : {}) };
    });
    session.attachments.add(attachment.id);
    return result;
  }
  private async asset(token: string, request: Extract<DocumentRequest, { action: 'asset' }>) {
    const { ctx } = this.session(token);
    if (!validDocumentPath(request.name) || request.name.includes('/') || [request.svg, request.attachmentId, request.path, request.generate].filter(value => value !== undefined).length !== 1) throw invalid();
    let bytes: Buffer; let origin: string;
    if (request.svg !== undefined) { bytes = Buffer.from(request.svg); origin = 'agent-svg'; }
    else if (request.path !== undefined) {
      const file = await this.projectFile(ctx, request.path, 20 * 1024 * 1024);
      bytes = file.bytes; origin = `project:${file.rel}`;
    } else {
      let attachmentId = request.attachmentId;
      if (request.generate) {
        const generated = await this.d.images.generate(ctx, { ...request.generate, count: 1 }, { signal: this.session(token).abort.signal, assertActive: () => { this.session(token); } }); this.session(token);
        attachmentId = generated.images[0]?.attachmentId;
        if (!attachmentId) throw new DomainError('conflict', m.srv_documents_unavailable());
      }
      const attachment = this.visible(ctx).find(a => a.id === attachmentId); if (!attachment) throw denied();
      bytes = (await this.d.attachments.content(attachment.id)).bytes; origin = `attachment:${attachment.id}`;
    }
    this.session(token);
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw invalid();
    let mime: string | null = imageMime(bytes);
    if (!mime && request.name.toLowerCase().endsWith('.svg')) {
      const svg = bytes.toString('utf8');
      if (!/<svg[\s>]/i.test(svg) || /<script|<!DOCTYPE|<!ENTITY|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?!#)|url\s*\(/i.test(svg)) throw invalid();
      mime = 'image/svg+xml';
    }
    if (!mime) throw invalid();
    const id = randomUUID(); const digest = hash(bytes); const [type, owner] = ownerOf(ctx);
    await mkdir(join(this.d.root, 'assets'), { recursive: true, mode: 0o700 });
    await writeFile(join(this.d.root, 'assets', id), bytes, { mode: 0o400, flag: 'wx' }); this.session(token);
    this.d.db.prepare('INSERT INTO studio_assets(id,project_id,owner_type,owner_id,name,mime,hash,origin) VALUES(?,?,?,?,?,?,?,?)').run(id, ctx.projectId, type, owner, request.name, mime, digest, origin);
    return { assetId: id, name: request.name, mime, hash: digest, origin };
  }
  private async render(token: string, request: RenderRequest) {
    const session = this.session(token); const { ctx } = session;
    const previous = request.documentId ? this.document(ctx, request.documentId) : null;
    if (previous ? request.expectedRevision !== previous.revision : request.expectedRevision !== undefined) throw new DomainError('conflict', m.srv_documents_revision());
    const assets: Record<string, Uint8Array> = Object.create(null); const assetMeta: Manifest['assets'] = {};
    for (const [name, id] of Object.entries(request.assets ?? {})) {
      if (!validDocumentPath(name)) throw invalid();
      const row = this.d.db.prepare('SELECT * FROM studio_assets WHERE id=?').get(id) as AssetRow | undefined; this.owned(ctx, row);
      assets[name] = await readFile(join(this.d.root, 'assets', id));
      if (hash(assets[name]!) !== row!.hash) throw invalid();
      assetMeta[name] = { id, hash: row!.hash };
    }
    const input = { entry: request.entry, sources: request.sources, assets }; validateDocument(input);
    const compiled = await compileDocument(input, { signal: session.abort.signal }); this.session(token);
    let pages: PdfPage[] = []; let previewError: string | undefined;
    try { pages = (await inspectPdf(compiled.pdf, { signal: session.abort.signal, ...(this.d.previewEndpoint ? { endpoint: this.d.previewEndpoint } : {}) })).pages; }
    catch (error) { previewError = error instanceof Error ? error.message : String(error); }
    this.session(token);
    const text = normalize(pages.map(page => page.text).join(' '));
    const missingText = (request.requirements?.requiredText ?? []).filter(required => !text.includes(normalize(required)));
    const documentId = previous?.id ?? randomUUID(); const revision = (previous?.revision ?? 0) + 1;
    const resourcesHash = hash(await readFile(join(DOCUMENT_ASSETS, 'manifest.json')));
    const sourceHash = hash(JSON.stringify({ entry: request.entry, sources: Object.entries(request.sources).sort(), assets: Object.entries(assetMeta).sort(), compiler: COMPILER_VERSION, resourcesHash }));
    const manifest: Manifest = { documentId, revision, title: request.title, entry: request.entry, files: Object.keys(request.sources), assets: assetMeta, sourceHash, compiler: COMPILER_VERSION, resourcesHash, createdAt: now(),
      ...(request.requirements ? { requirements: request.requirements } : {}),
      checks: { compile: 'pass', pdf: pages.length ? 'pass' : 'not_run', preview: pages.length ? 'pass' : 'not_run', assets: 'pass', requiredText: !request.requirements?.requiredText.length ? 'not_run' : pages.length ? missingText.length ? 'fail' : 'pass' : 'not_run', layout: 'unsupported' },
      missingText, diagnostics: compiled.diagnostics, ...(previewError ? { previewError } : {}), pages: pages.map(({ png: _, ...page }) => page),
    };
    const folderId = randomUUID(); const folder = join(this.d.root, 'revisions', folderId);
    await mkdir(join(folder, 'source'), { recursive: true, mode: 0o700 });
    for (const [name, bytes] of [...Object.entries(request.sources), ...Object.entries(assets)]) {
      const path = join(folder, 'source', name); await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, bytes, { mode: 0o400, flag: 'wx' });
    }
    await writeFile(join(folder, 'document.pdf'), compiled.pdf, { mode: 0o400, flag: 'wx' });
    for (const page of pages) await writeFile(join(folder, `page-${page.page}.png`), page.png, { mode: 0o400, flag: 'wx' });
    await writeFile(join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o400, flag: 'wx' }); this.session(token);
    transaction(this.d.db, () => {
      const [type, owner] = ownerOf(ctx);
      if (previous) {
        const result = this.d.db.prepare('UPDATE studio_documents SET revision=?,title=? WHERE id=? AND revision=?').run(revision, request.title, documentId, previous.revision);
        if (result.changes !== 1) throw new DomainError('conflict', m.srv_documents_revision());
      } else this.d.db.prepare('INSERT INTO studio_documents(id,project_id,owner_type,owner_id,title,revision,created_at) VALUES(?,?,?,?,?,?,?)').run(documentId, ctx.projectId, type, owner, request.title, revision, now());
      this.d.db.prepare('INSERT INTO studio_revisions(document_id,revision,manifest,folder) VALUES(?,?,?,?)').run(documentId, revision, JSON.stringify(manifest), folderId);
    });
    return { ...manifest, pageCount: pages.length || null, next: 'Inspect every page, fix issues by rendering with expectedRevision, then deliver this exact revision.' };
  }
  private async inspect(token: string, request: Extract<DocumentRequest, { action: 'inspect' }>) {
    const session = this.session(token); const { manifest, folder } = this.revision(session.ctx, request.documentId, request.revision);
    const requested = [...new Set(request.pages ?? manifest.pages.slice(0, 4).map(p => p.page))];
    if (requested.some(page => !manifest.pages.some(p => p.page === page))) throw invalid();
    const images = await Promise.all(requested.map(async page => ({ page, mimeType: 'image/png', data: (await readFile(join(folder, `page-${page}.png`))).toString('base64') })));
    this.session(token); for (const page of requested) session.seen.add(`${manifest.documentId}:${manifest.revision}:${page}`);
    const sources = request.source ? Object.fromEntries(await Promise.all(manifest.files.map(async name => [name, await readFile(join(folder, 'source', name), 'utf8')]))) : undefined;
    return { ...manifest, ...(sources ? { sources } : {}), images };
  }
  private async deliver(token: string, request: Extract<DocumentRequest, { action: 'deliver' }>) {
    const session = this.session(token); const { ctx } = session;
    const doc = this.document(ctx, request.documentId);
    if (doc.revision !== request.revision) throw new DomainError('conflict', m.srv_documents_revision());
    const { manifest, folder } = this.revision(ctx, doc.id, request.revision);
    const targetType = ctx.owner.type === 'work_item' ? 'work_item' : 'chat_message';
    const targetId = ctx.owner.type === 'work_item' ? ctx.owner.workItemId : ctx.owner.messageId;
    const delivered = this.d.db.prepare('SELECT pdf_id,source_id,review FROM studio_deliveries WHERE document_id=? AND revision=? AND target_type=? AND target_id=? AND stage=?').get(doc.id, request.revision, targetType, targetId, request.stage) as { pdf_id: string; source_id: string; review: string | null } | undefined;
    if (delivered) {
      const ids = [delivered.pdf_id, delivered.source_id];
      transaction(this.d.db, () => {
        if (ctx.owner.type === 'work_item') this.d.attachments.attachToWorkItem(ctx.owner.workItemId, ids, ctx.agentName);
        else this.d.attachments.link(ids, 'chat_message', ctx.owner.messageId);
        this.d.events.append({ projectId: ctx.projectId, type: 'documents.delivered', payload: { ...ctx.owner, documentId: doc.id, revision: manifest.revision, stage: request.stage, owner: ctx.owner, attachmentIds: ids, agentName: ctx.agentName }, actor: ctx.agentName });
      });
      return { documentId: doc.id, revision: manifest.revision, stage: request.stage, checks: manifest.checks, pdf: this.d.attachments.get(delivered.pdf_id), source: this.d.attachments.get(delivered.source_id), review: delivered.review ? JSON.parse(delivered.review) : null };
    }
    if (request.stage === 'final') {
      if (manifest.checks.pdf !== 'pass' || manifest.checks.preview !== 'pass' || (manifest.requirements?.requiredText.length && manifest.checks.requiredText !== 'pass') || manifest.diagnostics.some(d => /font|glyph|character/i.test(d.message))) throw new DomainError('conflict', m.srv_documents_checks());
      if (!request.review || manifest.pages.some(page => !request.review!.pages.includes(page.page) || !session.seen.has(`${doc.id}:${manifest.revision}:${page.page}`))) throw new DomainError('conflict', m.srv_documents_review());
    }
    const entries = [...manifest.files, ...Object.keys(manifest.assets)].map(name => ({ name: `source/${name}`, path: join(folder, 'source', name) }));
    entries.push({ name: 'studio-manifest.json', path: join(folder, 'manifest.json') });
    const zip = await fileArchive(entries); this.session(token);
    const title = manifest.title.replace(/[\x00-\x1f/\\]/g, '-');
    const stem = `${title}-r${manifest.revision}${request.stage === 'draft' ? '.draft' : ''}`;
    const pdf = await this.d.attachments.upload(ctx.projectId, { name: `${stem}.pdf`, mime: 'application/pdf', bytes: await readFile(join(folder, 'document.pdf')), forWorkItem: true }, ctx.agentName);
    const source = await this.d.attachments.upload(ctx.projectId, { name: `${stem}.zip`, mime: 'application/zip', bytes: zip, forWorkItem: true }, ctx.agentName); this.session(token);
    const review = request.review ? { ...request.review, kind: 'author', agentId: ctx.agentId, agentName: ctx.agentName, revision: manifest.revision, sourceHash: manifest.sourceHash, at: now() } : null;
    transaction(this.d.db, () => {
      const ids = [pdf.id, source.id];
      if (ctx.owner.type === 'work_item') this.d.attachments.attachToWorkItem(ctx.owner.workItemId, ids, ctx.agentName);
      else this.d.attachments.link(ids, 'chat_message', ctx.owner.messageId);
      this.d.db.prepare('INSERT INTO studio_deliveries(document_id,revision,target_type,target_id,stage,pdf_id,source_id,review) VALUES(?,?,?,?,?,?,?,?)').run(doc.id, manifest.revision, targetType, targetId, request.stage, pdf.id, source.id, review ? JSON.stringify(review) : null);
      this.d.events.append({ projectId: ctx.projectId, type: 'documents.delivered', payload: { ...ctx.owner, documentId: doc.id, revision: manifest.revision, stage: request.stage, owner: ctx.owner, attachmentIds: ids, agentName: ctx.agentName }, actor: ctx.agentName });
    });
    return { documentId: doc.id, revision: manifest.revision, stage: request.stage, checks: manifest.checks, pdf, source, review };
  }
}
