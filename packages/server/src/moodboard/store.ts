/** Project-scoped references and proposals; Knowledge remains the only accepted design source. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { m } from '@orqestria/i18n';
import { MAX_CHAT_ATTACHMENT_BYTES, type Attachment, type AttachmentStore } from '../attachments.ts';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { contentHash, type KnowledgeDocument, type KnowledgeRevision, type KnowledgeStore } from '../knowledge.ts';
import { clip } from '../text.ts';
import type { ReferencePicture } from './pagePicture.ts';
import { validatePublicHttpsUrl } from './preview.ts';
import {
  DESIGN_CONTEXT_CHARS, DESIGN_KEY, DESIGN_MAX_CHARS, MAX_DESIGN_REFERENCES, imageRelativePath,
  type AddReferenceInput, type DesignBundle, type DesignContext, type DesignImage, type DesignProposal,
  type DesignWorkingCopy, type DesignWriteResult, type MoodboardReference, type MoodboardSnapshot,
  type ReferenceState, type SaveDesignInput, type UpdateReferenceInput, type DesignUserAuthorization,
} from './types.ts';

interface ReferenceRow {
  id: string; project_id: string; title: string; source_url: string | null; attachment_id: string | null;
  note: string; state: ReferenceState; version: number; created_by: string; updated_by: string;
  created_at: string; updated_at: string; archived_at: string | null;
}
interface WorkingRow {
  id: string; project_id: string; actor: string; scope_id: string; base_version: number;
  directory: string; cwd: string; reference_ids: string;
}
export interface MoodboardStoreDeps {
  db: Db; events: EventStore; knowledge: KnowledgeStore; attachments: AttachmentStore; root: string;
}
interface Authority { human?: boolean }
interface CopyAuthority { scopeId: string; assertCurrent?: () => void }
const footer = /\n*<!-- moodboard:references(?: [a-f0-9]+)? -->[\s\S]*$/;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;

export class MoodboardStore {
  private readonly d: MoodboardStoreDeps;
  private readonly pendingCopies = new Map<string, { fingerprint: string; result: Promise<DesignWorkingCopy> }>();
  private readonly filling = new Map<string, Promise<MoodboardReference>>();
  private readonly tried = new Set<string>();
  constructor(deps: MoodboardStoreDeps) { this.d = deps; }

  snapshot(projectId: string): MoodboardSnapshot {
    this.project(projectId);
    const references = this.references(projectId);
    const document = this.document(projectId);
    const revision = document?.currentVersion ? this.d.knowledge.revision(document.id, document.currentVersion) : null;
    const revisions = document ? this.d.knowledge.revisions(document.id) : [];
    const proposals = document ? this.d.knowledge.proposals(document.id) : [];
    return {
      projectId, references,
      design: document && revision && document.status === 'approved' ? { document, revision, referenceIds: this.savedReferences(revision.provenance).map((r) => r.id) } : null,
      proposals: proposals.map((p) => ({ ...p, referenceIds: this.savedReferences(p.provenance).map((r) => r.id), stale: this.proposalStale(projectId, p, document!.currentVersion) })),
      revisions: revisions.map((r) => ({ ...r, referenceIds: this.savedReferences(r.provenance).map((ref) => ref.id) })),
      selectionFingerprint: this.selectionFingerprint(projectId),
    };
  }

  addReference(projectId: string, input: AddReferenceInput, actor: string, authority: Authority = {}): MoodboardReference {
    return this.request(projectId, actor, input.requestId, 'reference.add', input, () => {
      this.project(projectId, true);
      const title = clean(input.title, 200);
      const note = clean(input.note ?? '', 4000, true);
      const sourceUrl = input.sourceUrl ? publicSource(input.sourceUrl) : null;
      const attachment = input.attachmentId ? this.projectImage(projectId, input.attachmentId) : null;
      if (!sourceUrl && !attachment) throw invalid();
      const state = input.state ?? 'candidate';
      if (!['candidate', 'liked', 'approved-design'].includes(state)) throw invalid();
      if (!authority.human && state !== 'candidate') throw permission();
      const id = randomUUID(), timestamp = now();
      this.d.db.prepare(`INSERT INTO moodboard_references
        (id,project_id,title,source_url,attachment_id,note,state,version,created_by,updated_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,1,?,?,?,?)`).run(id, projectId, title, sourceUrl, attachment?.id ?? null, note, state, actor, actor, timestamp, timestamp);
      const reference = this.getReference(projectId, id);
      this.recordReference(reference, input.reason);
      if (authority.human) this.syncApprovedReference(projectId, null, reference, actor, input.requestId);
      this.changed(projectId, 'reference_added', { referenceId: id }, actor);
      return reference;
    });
  }

  /**
   * Gives a link that has no picture the one its page shows; a person's accepted or archived reference stays as it is.
   * The reference keeps its version: what anyone wrote or chose did not change.
   */
  async fillPicture(projectId: string, id: string, picture: ReferencePicture): Promise<MoodboardReference> {
    const key = `${projectId}:${id}`;
    const running = this.filling.get(key);
    if (running) return running;
    const filling = (async () => {
      const before = this.getReference(projectId, id);
      if (!before.sourceUrl || before.attachmentId || before.archivedAt || before.state === 'approved-design') return before;
      const image = await picture(before.sourceUrl).catch(() => undefined);
      if (!image || !this.d.db.isOpen) return before;
      const attachment = await this.d.attachments.upload(projectId, image, before.createdBy);
      if (!this.d.db.isOpen) return before;
      const { changes } = this.d.db.prepare("UPDATE moodboard_references SET attachment_id=? WHERE id=? AND project_id=? AND attachment_id IS NULL AND archived_at IS NULL AND state<>'approved-design'").run(attachment.id, id, projectId);
      if (changes) this.changed(projectId, 'reference_updated', { referenceId: id }, before.createdBy);
      return this.getReference(projectId, id);
    })().finally(() => this.filling.delete(key));
    this.filling.set(key, filling);
    return filling;
  }

  /** The links added before they got pictures, one at a time, each tried once while the runtime runs. */
  async fillPictures(projectId: string, picture: ReferencePicture): Promise<void> {
    for (const ref of this.references(projectId)) {
      if (!ref.sourceUrl || ref.attachmentId || ref.archivedAt || this.tried.has(ref.id)) continue;
      this.tried.add(ref.id);
      await this.fillPicture(projectId, ref.id, picture);
      if (!this.d.db.isOpen) return;
    }
  }

  updateReference(projectId: string, id: string, input: UpdateReferenceInput, actor: string, authority: Authority = {}): MoodboardReference {
    return this.writeReference(projectId, id, input, actor, authority);
  }

  /** Removing a reference hides it from current use; historical revisions retain their bytes. */
  deleteReference(projectId: string, id: string, input: { expectedVersion: number; requestId: string; reason: string }, actor: string, authorization?: DesignUserAuthorization): MoodboardReference {
    if (authorization) this.assertChatAuthorization(projectId, actor, authorization);
    clean(input.reason, 4000);
    return this.writeReference(projectId, id, { expectedVersion: input.expectedVersion, requestId: input.requestId, reason: input.reason, archived: true }, actor,
      { human: Boolean(authorization) }, authorization, 'reference.delete');
  }

  updateReferenceFromChat(projectId: string, id: string, input: { expectedVersion: number; requestId: string; reason: string; title?: string; note?: string }, actor: string, authorization: DesignUserAuthorization): MoodboardReference {
    this.assertChatAuthorization(projectId, actor, authorization);
    if (Object.keys(input).some(key => !['expectedVersion', 'requestId', 'reason', 'title', 'note'].includes(key))) throw permission();
    clean(input.reason, 4000);
    return this.writeReference(projectId, id, input, actor, { human: true }, authorization, 'reference.chat.update');
  }

  private writeReference(projectId: string, id: string, input: UpdateReferenceInput, actor: string, authority: Authority,
    authorization?: DesignUserAuthorization, operation = 'reference.update'): MoodboardReference {
    return this.request(projectId, actor, input.requestId, operation, { id, ...input, ...(authorization ? { userAuthorization: authorization } : {}) }, () => {
      this.project(projectId, true);
      const previous = this.getReference(projectId, id);
      if (previous.version !== input.expectedVersion) throw conflict();
      if (!authority.human && (previous.createdBy !== actor || previous.state !== 'candidate' || input.state && input.state !== 'candidate')) throw permission();
      if (input.state && !['candidate', 'liked', 'approved-design'].includes(input.state)) throw invalid();
      const title = input.title === undefined ? previous.title : clean(input.title, 200);
      const note = input.note === undefined ? previous.note : clean(input.note, 4000, true);
      const timestamp = now();
      this.d.db.prepare(`UPDATE moodboard_references SET title=?,note=?,state=?,version=version+1,updated_by=?,updated_at=?,archived_at=? WHERE id=?`)
        .run(title, note, input.state ?? previous.state, actor, timestamp, input.archived === undefined ? previous.archivedAt : input.archived ? timestamp : null, id);
      const reference = this.getReference(projectId, id);
      this.recordReference(reference, input.reason, authorization);
      if (authority.human) this.syncApprovedReference(projectId, previous, reference, actor, input.requestId, authorization);
      this.changed(projectId, 'reference_updated', { referenceId: id, ...(authorization ? { userAuthorization: authorization } : {}) }, actor);
      return reference;
    });
  }

  saveDesign(projectId: string, input: SaveDesignInput, actor: string, human = false): DesignWriteResult {
    return this.writeDesign(projectId, input, actor, human);
  }

  saveDesignFromChat(projectId: string, input: SaveDesignInput, actor: string, authorization: DesignUserAuthorization): DesignWriteResult {
    this.assertChatAuthorization(projectId, actor, authorization);
    return this.writeDesign(projectId, input, actor, true, authorization, this.messageImages(projectId, authorization));
  }

  /** A suggested design from chat stays a protected proposal; it still carries the images the person sent with the request. */
  proposeDesignFromChat(projectId: string, input: SaveDesignInput, actor: string, authorization: DesignUserAuthorization): DesignWriteResult {
    this.assertChatAuthorization(projectId, actor, authorization);
    return this.writeDesign(projectId, input, actor, false, undefined, this.messageImages(projectId, authorization));
  }

  /** The images attached to the authorizing user message: a design made from them must not keep only their description. */
  private messageImages(projectId: string, authorization: DesignUserAuthorization): Attachment[] {
    return this.d.attachments.forOwner('chat_message', authorization.userMessageId).filter((a) => a.kind === 'image' && a.projectId === projectId);
  }

  /** An image already on the moodboard keeps its reference; a new one becomes a candidate, never approved inspiration. */
  private imageReference(projectId: string, image: Attachment, actor: string, requestId: string, reason: string): string {
    const existing = this.d.db.prepare('SELECT id FROM moodboard_references WHERE project_id=? AND attachment_id=? AND archived_at IS NULL ORDER BY created_at LIMIT 1')
      .get(projectId, image.id) as { id: string } | undefined;
    if (existing) return existing.id;
    return this.addReference(projectId, { title: image.name.slice(0, 200) || image.id, attachmentId: image.id, reason,
      requestId: childRequestId(requestId, `message-image:${image.id}`) }, actor).id;
  }

  private writeDesign(projectId: string, input: SaveDesignInput, actor: string, human: boolean, authorization?: DesignUserAuthorization, images: Attachment[] = []): DesignWriteResult {
    return this.request(projectId, actor, input.requestId, authorization ? 'design.chat.save' : human ? 'design.save' : 'design.propose',
      { ...input, ...(authorization ? { userAuthorization: authorization } : {}) }, () => {
      this.project(projectId, true);
      const current = this.document(projectId);
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw invalid();
      if ((current?.currentVersion ?? 0) !== input.expectedVersion) throw conflict();
      const reason = clean(input.reason, 4000);
      if (input.selectionFingerprint !== undefined && input.selectionFingerprint !== this.selectionFingerprint(projectId)) throw stale();
      const chosen = input.referenceIds ?? (current?.currentVersion ? this.savedReferences(this.d.knowledge.revision(current.id, current.currentVersion).provenance).map((r) => r.id) : []);
      const referenceIds = [...new Set([...chosen, ...images.map((image) => this.imageReference(projectId, image, actor, input.requestId, reason))])];
      const references = this.validateReferences(projectId, referenceIds);
      const content = this.markdown(input.content, references);
      const provenance = { source: human ? 'human' : 'moodboard_agent', editedBy: actor, baseVersion: input.expectedVersion, reason, requestId: input.requestId,
        moodboardReferences: references, ...(input.selectionFingerprint ? { moodboardSelection: input.selectionFingerprint } : {}),
        ...(authorization ? { userAuthorization: authorization } : {}) };
      const document = current ?? this.createDraft(projectId);
      let result: DesignWriteResult;
      if (human) {
        result = this.d.knowledge.humanEdit(document.id, { content, expectedVersion: input.expectedVersion }, actor);
        if (result.changed && result.revision) this.setProvenance(result.revision, provenance);
      } else {
        const proposal = this.d.knowledge.proposeRevision({ documentId: document.id, content, provenance, actor, reason: 'protected' });
        result = { document: this.d.knowledge.getDocument(document.id), revision: null, changed: false, proposal };
      }
      this.changed(projectId, human ? 'design_saved' : 'design_proposed', { documentId: document.id, version: result.revision?.version ?? null,
        proposalId: result.proposal?.id ?? null, ...(authorization ? { userAuthorization: authorization } : {}) }, actor);
      return result;
    });
  }

  decideProposal(projectId: string, id: string, decision: 'accept' | 'reject' | 'accepted' | 'rejected', actor: string,
    input: { content?: string; expectedVersion?: number; requestId?: string } = {}): { proposal: DesignProposal; revision: KnowledgeRevision | null } {
    const accept = decision === 'accept' || decision === 'accepted';
    if (!['accept', 'reject', 'accepted', 'rejected'].includes(decision)) throw invalid();
    return this.request(projectId, actor, input.requestId ?? `decision:${id}:${decision}`, 'design.decide', { id, decision, ...input }, () => {
      this.project(projectId, true);
      const document = this.document(projectId);
      const proposal = this.snapshot(projectId).proposals.find((p) => p.id === id);
      if (!document || !proposal) throw notFound();
      if (proposal.state !== 'pending') throw conflict();
      if (accept && !Array.isArray(proposal.provenance.moodboardReferences)) throw permission();
      if (accept && (proposal.stale || input.expectedVersion !== undefined && document.currentVersion !== input.expectedVersion)) throw stale();
      let revision: KnowledgeRevision | null = null;
      if (accept && input.content !== undefined && input.content !== proposal.content) {
        const references = this.savedReferences(proposal.provenance);
        const result = this.d.knowledge.humanEdit(document.id, { content: this.markdown(input.content, references), expectedVersion: document.currentVersion }, actor);
        revision = result.revision;
        if (revision && result.changed) this.setProvenance(revision, { ...proposal.provenance, proposalId: id, acceptedBy: actor, editedBeforeAcceptance: true });
        this.d.db.prepare("UPDATE knowledge_proposals SET state='accepted',decided_by=?,decided_at=? WHERE id=?").run(actor, now(), id);
        this.d.events.append({ projectId, type: 'knowledge.proposal_decided', payload: { proposalId: id, documentId: document.id, decision: 'accept' }, actor });
      } else {
        revision = this.d.knowledge.decideProposal(id, accept ? 'accept' : 'reject', actor).revision;
      }
      this.changed(projectId, 'design_decided', { proposalId: id, decision: accept ? 'accept' : 'reject' }, actor);
      return { proposal: this.snapshot(projectId).proposals.find((p) => p.id === id)!, revision };
    });
  }

  restoreRevision(projectId: string, input: { version: number; expectedVersion: number; requestId: string; reason: string }, actor: string): DesignWriteResult {
    return this.request(projectId, actor, input.requestId, 'design.restore', input, () => {
      this.project(projectId, true);
      const document = this.document(projectId);
      if (!document || document.currentVersion !== input.expectedVersion) throw conflict();
      const previous = this.d.knowledge.revision(document.id, input.version);
      const result = this.d.knowledge.humanEdit(document.id, { content: previous.content, expectedVersion: input.expectedVersion }, actor);
      if (result.changed && result.revision) this.setProvenance(result.revision, { source: 'human', editedBy: actor, restoredVersion: input.version,
        baseVersion: input.expectedVersion, reason: clean(input.reason, 4000), moodboardReferences: this.savedReferences(previous.provenance) });
      this.changed(projectId, 'design_restored', { version: result.revision?.version ?? null, restoredVersion: input.version }, actor);
      return result;
    });
  }

  context(projectId: string): DesignContext {
    this.project(projectId);
    const document = this.document(projectId);
    if (!document || document.status !== 'approved' || !document.currentVersion) return null;
    const revision = this.d.knowledge.revision(document.id, document.currentVersion);
    return { title: document.title, content: clip(revision.content, DESIGN_CONTEXT_CHARS), ref: {
      documentId: document.id, canonicalKey: DESIGN_KEY, docType: 'ux', version: revision.version,
      contentHash: revision.contentHash, reason: 'accepted project design',
    } };
  }

  /** Immutable, reproducible projection; no repository file is overwritten. */
  async bundle(projectId: string, version?: number): Promise<DesignBundle> {
    this.project(projectId);
    const document = this.document(projectId);
    if (!document?.currentVersion || document.status !== 'approved') throw new DomainError('not_found', m.srv_moodboard_no_design());
    const revision = this.d.knowledge.revision(document.id, version ?? document.currentVersion);
    const references = this.savedReferences(revision.provenance);
    const directory = join(this.d.root, contentHash(projectId).slice(0, 24), `${revision.version}-${revision.contentHash}`);
    await safeDirectories(this.d.root, relative(this.d.root, directory));
    const images: DesignImage[] = [];
    for (const reference of references) {
      if (!reference.attachmentId) continue;
      const attachment = this.projectImage(projectId, reference.attachmentId);
      const relativePath = imageRelativePath(attachment), path = join(directory, relativePath);
      await safeDirectories(directory, 'images');
      await immutableWrite(path, (await this.d.attachments.content(attachment.id)).bytes);
      images.push({ referenceId: reference.id, attachmentId: attachment.id, path, relativePath, mime: attachment.mime });
    }
    const markdownPath = join(directory, 'design.md');
    await immutableWrite(markdownPath, Buffer.from(revision.content));
    return { projectId, documentId: document.id, version: revision.version, contentHash: revision.contentHash, dir: directory, markdownPath, images,
      files: [{ path: markdownPath, dir: directory, kind: 'text', mime: 'text/markdown', withPrompt: false },
        ...images.map((image) => ({ path: image.path, dir: directory, kind: 'image' as const, mime: image.mime, withPrompt: false }))] };
  }

  async createWorkingCopy(projectId: string, input: CopyAuthority & { expectedVersion: number; cwd: string; requestId?: string }, actor: string): Promise<DesignWorkingCopy> {
    this.project(projectId, true);
    input.assertCurrent?.();
    const requestId = input.requestId ?? randomUUID();
    const payload = { scopeId: input.scopeId, expectedVersion: input.expectedVersion, cwd: input.cwd };
    const cached = this.cached<DesignWorkingCopy>(projectId, actor, requestId, 'working.create', payload);
    if (cached) return cached;
    const key = JSON.stringify([projectId, actor, requestId]), fingerprint = contentHash(stableJson(payload));
    const pending = this.pendingCopies.get(key);
    if (pending) {
      if (pending.fingerprint !== fingerprint) throw new DomainError('idempotency_conflict', m.srv_work_idempotency_conflict());
      const result = await pending.result;
      input.assertCurrent?.();
      return result;
    }
    const result = this.createWorkingFiles(projectId, input, actor).then((copy) => this.request(projectId, actor, requestId, 'working.create', payload, () => copy));
    this.pendingCopies.set(key, { fingerprint, result });
    try { return await result; } finally { this.pendingCopies.delete(key); }
  }

  private async createWorkingFiles(projectId: string, input: CopyAuthority & { expectedVersion: number; cwd: string }, actor: string): Promise<DesignWorkingCopy> {
    this.project(projectId, true);
    clean(input.scopeId, 300);
    const current = this.snapshot(projectId).design;
    if ((current?.revision.version ?? 0) !== input.expectedVersion) throw conflict();
    const cwd = await realpath(input.cwd);
    const id = randomUUID();
    const directory = await safeDirectories(cwd, `.orqestria/design-edit/${id}`);
    input.assertCurrent?.();
    this.project(projectId, true);
    if ((this.document(projectId)?.currentVersion ?? 0) !== input.expectedVersion) throw conflict();
    // Reserve this exact directory before writing bytes so checkpoints can exclude it even
    // when allocation fails. Keep the ownership row and incomplete draft for recovery.
    this.d.db.prepare(`INSERT INTO moodboard_working_copies (id,project_id,actor,scope_id,base_version,directory,cwd,reference_ids,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, projectId, actor, input.scopeId, input.expectedVersion, directory, cwd, JSON.stringify(current?.referenceIds ?? []), now());
    const bundle = current ? await this.bundle(projectId, input.expectedVersion) : null;
    await writeFile(join(directory, 'design.md'), bundle ? await readFile(bundle.markdownPath) : '', { flag: 'wx', mode: 0o600 });
    const images: DesignImage[] = [];
    const copiedImages = new Set<string>();
    await safeDirectories(directory, 'images');
    for (const image of bundle?.images ?? []) {
      const path = join(directory, image.relativePath);
      if (!copiedImages.has(image.relativePath)) {
        await copyFile(image.path, path, constants.COPYFILE_EXCL);
        await chmod(path, 0o600);
        copiedImages.add(image.relativePath);
      }
      images.push({ ...image, path });
    }
    input.assertCurrent?.();
    this.project(projectId, true);
    if ((this.document(projectId)?.currentVersion ?? 0) !== input.expectedVersion) throw conflict();
    return { id, projectId, baseVersion: input.expectedVersion, dir: directory, markdownPath: join(directory, 'design.md'), images };
  }

  async importWorkingCopy(projectId: string, id: string, input: CopyAuthority & { requestId: string; reason: string; referenceIds?: string[] }, actor: string): Promise<DesignWriteResult> {
    const cached = this.cached<DesignWriteResult>(projectId, actor, input.requestId, 'working.import', { id, scopeId: input.scopeId, reason: input.reason, referenceIds: input.referenceIds });
    if (cached) return cached;
    const copy = this.workingCopy(projectId, id, input.scopeId, actor);
    let content = (await safeRead(copy.cwd, relative(copy.cwd, join(copy.directory, 'design.md')), DESIGN_MAX_CHARS * 4)).toString('utf8');
    if (content.length > DESIGN_MAX_CHARS) throw tooLarge();
    const referenceIds = input.referenceIds ?? JSON.parse(copy.reference_ids) as string[];
    const refs = new Set(referenceIds);
    // Images are optional, but every local image named by the file is checked and captured. An
    // edited picture creates a new reference; historical attachment bytes are never changed.
    const paths = [...new Set(markdownImagePaths(content))];
    for (const path of paths) {
      if (!/^images\/[a-z\d._-]+$/i.test(path)) throw fileInvalid();
      const ref = await this.importImageFromWorkingCopy(projectId, id, { ...input, path, requestId: childRequestId(input.requestId, `image:${contentHash(path).slice(0, 20)}`), title: path.split('/').at(-1)! }, actor);
      for (const oldId of refs) {
        const old = this.getReference(projectId, oldId);
        if (old.attachment && imageRelativePath(old.attachment) === path && old.attachmentId !== ref.attachmentId) refs.delete(oldId);
      }
      refs.add(ref.id);
      content = content.split(path).join(imageRelativePath(ref.attachment!));
    }
    input.assertCurrent?.();
    this.workingCopy(projectId, id, input.scopeId, actor);
    const payload = { id, scopeId: input.scopeId, reason: input.reason, referenceIds: input.referenceIds };
    return this.request(projectId, actor, input.requestId, 'working.import', payload, () => this.saveDesign(projectId, {
      content, expectedVersion: copy.base_version, requestId: childRequestId(input.requestId, 'proposal'), reason: input.reason, referenceIds: [...refs],
    }, actor));
  }

  async importImageFromWorkingCopy(projectId: string, id: string,
    input: CopyAuthority & { path: string; requestId: string; reason: string; title: string; note?: string }, actor: string): Promise<MoodboardReference> {
    const payload = { id, path: input.path, scopeId: input.scopeId, reason: input.reason, title: input.title, note: input.note };
    const cached = this.cached<MoodboardReference>(projectId, actor, input.requestId, 'working.image', payload);
    if (cached) return cached;
    const copy = this.workingCopy(projectId, id, input.scopeId, actor);
    clean(input.reason, 4000);
    if (!/^images\/[a-z\d._-]+$/i.test(input.path)) throw fileInvalid();
    const bytes = await safeRead(copy.cwd, relative(copy.cwd, join(copy.directory, input.path)), MAX_CHAT_ATTACHMENT_BYTES);
    input.assertCurrent?.();
    this.workingCopy(projectId, id, input.scopeId, actor);
    // Preserve the existing reference if the copied image was only read, not edited.
    for (const refId of JSON.parse(copy.reference_ids) as string[]) {
      const ref = this.getReference(projectId, refId);
      if (!ref.attachment || imageRelativePath(ref.attachment) !== input.path) continue;
      if ((await this.d.attachments.content(ref.attachment.id)).bytes.equals(bytes)) {
        input.assertCurrent?.();
        return this.request(projectId, actor, input.requestId, 'working.image', payload, () => ref);
      }
    }
    const attachment = await this.d.attachments.upload(projectId, { name: input.path.split('/').at(-1)!, mime: '', bytes }, actor);
    input.assertCurrent?.();
    this.workingCopy(projectId, id, input.scopeId, actor);
    if (attachment.kind !== 'image') throw new DomainError('validation_error', m.srv_moodboard_image_required());
    return this.request(projectId, actor, input.requestId, 'working.image', payload, () => this.addReference(projectId, {
      title: input.title, note: input.note, attachmentId: attachment.id, requestId: childRequestId(input.requestId, 'reference'),
    }, actor));
  }

  getReference(projectId: string, id: string): MoodboardReference {
    const row = this.d.db.prepare('SELECT * FROM moodboard_references WHERE project_id=? AND id=?').get(projectId, id) as ReferenceRow | undefined;
    if (!row) throw notFound();
    return this.toReference(row);
  }

  selectionFingerprint(projectId: string): string {
    return contentHash(JSON.stringify(this.references(projectId).filter((r) => !r.archivedAt && r.state === 'liked').map((r) => [r.id, r.version]).sort()));
  }

  /** Explicit sample approval is itself a human design decision; it needs no model pass. */
  private syncApprovedReference(projectId: string, previous: MoodboardReference | null, reference: MoodboardReference, actor: string, requestId: string, authorization?: DesignUserAuthorization): void {
    const document = this.document(projectId);
    const revision = document?.currentVersion ? this.d.knowledge.revision(document.id, document.currentVersion) : null;
    const before = revision ? this.savedReferences(revision.provenance) : [];
    if (reference.state !== 'approved-design' && previous?.state !== 'approved-design'
      && !(reference.archivedAt && before.some((ref) => ref.id === reference.id))) return;
    const ids = before.filter((ref) => ref.id !== reference.id).map((ref) => ref.id);
    if (reference.state === 'approved-design' && !reference.archivedAt) ids.push(reference.id);
    if (!revision && !ids.length) return;
    let content = revision?.content.replace(footer, '').trim() ?? `# ${m.srv_moodboard_design_title()}`;
    // Removing a sample also removes any embedded copy of that picture, retaining its caption.
    if (!ids.includes(reference.id) && reference.attachment && !before.some(ref => ids.includes(ref.id) && ref.attachmentId === reference.attachmentId)) {
      const path = imageRelativePath(reference.attachment);
      // Remove markup only, so nested/escaped captions stay intact and shared images survive.
      const spans = markdownImages(content).filter(image => image.path === path).flatMap(image => [
        { start: image.start, end: image.start + 2 },
        { start: image.start + 2 + image.caption.length, end: image.end },
      ]).sort((a, b) => b.start - a.start);
      for (const span of spans) {
        content = content.slice(0, span.start) + content.slice(span.end);
      }
    }
    this.writeDesign(projectId, { content: content || `# ${m.srv_moodboard_design_title()}`, expectedVersion: document?.currentVersion ?? 0,
      requestId: childRequestId(requestId, 'sample'), reason: m.srv_moodboard_sample_changed_reason(), referenceIds: ids }, actor, true, authorization);
  }

  private references(projectId: string): MoodboardReference[] {
    return (this.d.db.prepare('SELECT * FROM moodboard_references WHERE project_id=? ORDER BY created_at,rowid').all(projectId) as unknown as ReferenceRow[]).map((r) => this.toReference(r));
  }
  private toReference(row: ReferenceRow): MoodboardReference {
    return { id: row.id, projectId: row.project_id, title: row.title, sourceUrl: row.source_url, attachmentId: row.attachment_id,
      attachment: row.attachment_id ? this.d.attachments.get(row.attachment_id) : null, note: row.note, state: row.state, version: row.version,
      createdBy: row.created_by, updatedBy: row.updated_by, createdAt: row.created_at, updatedAt: row.updated_at, archivedAt: row.archived_at };
  }
  private recordReference(ref: MoodboardReference, reason?: string, authorization?: DesignUserAuthorization): void {
    if (reason !== undefined) clean(reason, 4000);
    this.d.db.prepare('INSERT INTO moodboard_reference_versions (reference_id,version,snapshot,created_at) VALUES (?,?,?,?)').run(ref.id, ref.version,
      JSON.stringify({ ...ref, ...(reason ? { reason } : {}), ...(authorization ? { userAuthorization: authorization } : {}) }), now());
  }

  /** Recheck durable authority on each call, including receipt replay after a reply was revoked. */
  private assertChatAuthorization(projectId: string, actor: string, authorization: DesignUserAuthorization): void {
    if (!authorization || !actor.startsWith('agent:') || [authorization.conversationId, authorization.userMessageId, authorization.replyMessageId, authorization.actor]
      .some(value => typeof value !== 'string' || !value.trim() || value.length > 200)) throw permission();
    const agentId = actor.slice('agent:'.length);
    const row = this.d.db.prepare(`SELECT c.agent_id AS conversation_agent, r.agent_id AS reply_agent, r.author AS reply_author, g.id AS registered_agent, g.system, p.settings
      FROM chat_conversations c JOIN projects p ON p.id=c.project_id JOIN chat_messages r ON r.conversation_id=c.id
      JOIN chat_messages u ON u.conversation_id=c.id LEFT JOIN agents g ON g.id=?
      WHERE c.id=? AND c.project_id=? AND p.status='active' AND (g.active=1 OR (g.id IS NULL AND ?='cortex' AND r.agent_id IS NULL AND r.author='Cortex'))
        AND r.id=? AND r.role='assistant' AND r.kind='message' AND r.status='running'
        AND r.invited_by IS NULL AND r.round IS NULL AND r.task_id IS NULL
        AND u.id=? AND u.role='user' AND u.kind='message' AND u.status='done' AND u.author=?
        AND u.agent_id IS NULL AND u.invited_by IS NULL AND u.round IS NULL AND u.task_id IS NULL
        AND (u.created_at < r.created_at OR (u.created_at=r.created_at AND u.rowid<r.rowid))
        AND u.id=(SELECT latest.id FROM chat_messages latest WHERE latest.conversation_id=c.id AND latest.role='user' AND latest.kind='message'
          AND NOT EXISTS (SELECT 1 FROM chat_messages q WHERE q.conversation_id=c.id AND json_extract(q.wait_job,'$.queued')=1 AND json_extract(q.wait_job,'$.humanUserMessageId')=latest.id)
          ORDER BY latest.created_at DESC,latest.rowid DESC LIMIT 1)`)
      .get(agentId, authorization.conversationId, projectId, agentId, authorization.replyMessageId, authorization.userMessageId, authorization.actor) as {
        conversation_agent: string | null; reply_agent: string | null; reply_author: string; registered_agent: string | null; system: string | null; settings: string;
      } | undefined;
    if (!row || (row.reply_agent === null
      ? row.conversation_agent !== null || row.reply_author !== 'Cortex' || !(row.system === 'cortex' || !row.registered_agent && agentId === 'cortex')
      : row.reply_agent !== agentId || row.conversation_agent !== agentId)) throw permission();
    try {
      const settings = JSON.parse(row.settings) as { inactiveAgentIds?: unknown };
      if (settings.inactiveAgentIds !== undefined && (!Array.isArray(settings.inactiveAgentIds) || settings.inactiveAgentIds.includes(agentId))) throw permission();
    } catch { throw permission(); }
  }
  private document(projectId: string): KnowledgeDocument | null {
    const row = this.d.db.prepare('SELECT id FROM knowledge_documents WHERE project_id=? AND canonical_key=?').get(projectId, DESIGN_KEY) as { id: string } | undefined;
    return row ? this.d.knowledge.getDocument(row.id) : null;
  }
  private createDraft(projectId: string): KnowledgeDocument {
    const id = randomUUID(), timestamp = now();
    // KnowledgeStore's generic createDocument approves immediately. This empty shell has no
    // revision and cannot enter accepted context until its first proposal is approved.
    this.d.db.prepare(`INSERT INTO knowledge_documents (id,project_id,canonical_key,doc_type,title,status,current_version,human_protected,work_item_id,created_at,updated_at)
      VALUES (?,?,?,'ux',?,'draft',0,1,NULL,?,?)`).run(id, projectId, DESIGN_KEY, m.srv_moodboard_design_title(), timestamp, timestamp);
    return this.d.knowledge.getDocument(id);
  }
  private setProvenance(revision: KnowledgeRevision, provenance: Record<string, unknown>): void {
    revision.provenance = { ...revision.provenance, ...provenance };
    this.d.db.prepare('UPDATE knowledge_revisions SET provenance=? WHERE id=?').run(JSON.stringify(revision.provenance), revision.id);
  }
  private savedReferences(provenance: Record<string, unknown>): MoodboardReference[] {
    return Array.isArray(provenance.moodboardReferences) ? provenance.moodboardReferences as MoodboardReference[] : [];
  }
  private validateReferences(projectId: string, ids: string[]): MoodboardReference[] {
    if (!Array.isArray(ids) || ids.length > MAX_DESIGN_REFERENCES || ids.some((id) => typeof id !== 'string')) throw invalid();
    return [...new Set(ids)].map((id) => { const ref = this.getReference(projectId, id); if (ref.archivedAt) throw stale(); return ref; });
  }
  private proposalStale(projectId: string, proposal: { baseVersion: number; provenance: Record<string, unknown> }, currentVersion: number): boolean {
    if (proposal.baseVersion !== currentVersion) return true;
    if (typeof proposal.provenance.moodboardSelection === 'string' && proposal.provenance.moodboardSelection !== this.selectionFingerprint(projectId)) return true;
    return this.savedReferences(proposal.provenance).some((ref) => {
      const current = this.d.db.prepare('SELECT version,archived_at FROM moodboard_references WHERE id=? AND project_id=?').get(ref.id, projectId) as { version: number; archived_at: string | null } | undefined;
      return !current || current.version !== ref.version || Boolean(current.archived_at);
    });
  }
  private markdown(raw: string, references: MoodboardReference[]): string {
    const body = clean(raw, DESIGN_MAX_CHARS).replace(footer, '').trim();
    const allowed = new Set(references.filter((r) => r.attachment).map((r) => imageRelativePath(r.attachment!)));
    if (!references.length) { validateMarkdownImages(body, allowed); return body; }
    const lines = references.flatMap((ref) => [
      ref.attachment ? `![${escapeMarkdown(ref.title)}](${imageRelativePath(ref.attachment)})` : `**${escapeMarkdown(ref.title)}**`,
      ...(ref.sourceUrl ? [`[${escapeMarkdown(ref.title)}](<${ref.sourceUrl}>)`] : []),
      ...(ref.note ? [literalMarkdown(ref.note)] : []), '',
    ]);
    const result = `${body}\n\n<!-- moodboard:references ${contentHash(JSON.stringify(references)).slice(0, 16)} -->\n## ${m.srv_moodboard_references_heading()}\n\n${lines.join('\n').trim()}\n`;
    if (result.length > DESIGN_MAX_CHARS) throw tooLarge();
    validateMarkdownImages(result, allowed);
    return result;
  }
  private project(projectId: string, write = false): void {
    const row = this.d.db.prepare('SELECT status FROM projects WHERE id=?').get(projectId) as { status: string } | undefined;
    if (!row) throw notFound();
    if (write && row.status !== 'active') throw new DomainError('validation_error', m.srv_chat_project_archived());
  }
  private projectImage(projectId: string, id: string): Attachment {
    const attachment = this.d.attachments.get(id);
    if (attachment.projectId !== projectId) throw notFound();
    if (attachment.kind !== 'image') throw new DomainError('validation_error', m.srv_moodboard_image_required());
    return attachment;
  }
  private workingCopy(projectId: string, id: string, scopeId: string, actor: string): WorkingRow {
    this.project(projectId, true);
    if (!uuid.test(id)) throw notFound();
    const row = this.d.db.prepare('SELECT * FROM moodboard_working_copies WHERE id=? AND project_id=? AND actor=? AND scope_id=?').get(id, projectId, actor, scopeId) as WorkingRow | undefined;
    if (!row) throw notFound();
    if (!isWithin(row.cwd, row.directory) || !isWithin(join(row.cwd, '.orqestria', 'design-edit'), row.directory)) throw fileInvalid();
    return row;
  }
  private changed(projectId: string, kind: string, payload: Record<string, unknown>, actor: string): void {
    this.d.events.append({ projectId, type: `roadmap.moodboard_${kind}`, payload, actor });
  }
  private cached<T>(projectId: string, actor: string, requestId: string, operation: string, input: unknown): T | null {
    clean(requestId, 200);
    const previous = this.d.db.prepare('SELECT operation,fingerprint,result FROM moodboard_requests WHERE project_id=? AND actor=? AND request_id=?').get(projectId, actor, requestId) as { operation: string; fingerprint: string; result: string } | undefined;
    if (!previous) return null;
    if (previous.operation !== operation || previous.fingerprint !== contentHash(stableJson(input))) throw new DomainError('idempotency_conflict', m.srv_work_idempotency_conflict());
    return JSON.parse(previous.result) as T;
  }
  private request<T>(projectId: string, actor: string, requestId: string, operation: string, input: unknown, execute: () => T): T {
    return transaction(this.d.db, () => {
      const cached = this.cached<T>(projectId, actor, requestId, operation, input);
      if (cached) return cached;
      const result = execute();
      this.d.db.prepare('INSERT INTO moodboard_requests (project_id,actor,request_id,operation,fingerprint,result,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(projectId, actor, requestId, operation, contentHash(stableJson(input)), JSON.stringify(result), now());
      return result;
    });
  }
}

function childRequestId(parent: string, operation: string): string { return `${operation}:${contentHash(parent)}`; }
function clean(value: string, max: number, empty = false): string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || value.includes('\0')) throw invalid();
  return value.trim();
}
function publicSource(value: string): string { return validatePublicHttpsUrl(value).href; }

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b))) : item);
}
function escapeMarkdown(value: string): string { return literalMarkdown(value).replace(/\r?\n/g, ' '); }
/** Notes are plain source data, never additional Markdown links, HTML or image instructions. */
function literalMarkdown(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\\x60*_{}\[\]()#+\-.!|<>]/g, '\\$&');
}
function validateMarkdownImages(content: string, allowed: Set<string>): void {
  for (const path of markdownImagePaths(content)) if (!allowed.has(path)) throw fileInvalid();
}
/** Inline local images are supported. Reference/HTML forms are explicitly refused so they
 * cannot evade path capture in either a proposal or an imported working copy. */
function markdownImagePaths(content: string): string[] {
  return markdownImages(content).map(image => image.path);
}
function markdownImages(content: string): Array<{ path: string; caption: string; start: number; end: number }> {
  // Raw HTML is outside this file format, including input/image and video/poster variants.
  // HTTPS autolinks are Markdown, and generated metadata comments remain valid.
  for (const tag of content.matchAll(/<\/?[a-z][^>]*>/gi)) {
    if (!/^<https:\/\/[^<>\s]+>$/i.test(tag[0]) && !/^<images\/[a-z\d._-]+>$/i.test(tag[0])) throw imageSyntax();
  }
  const images: Array<{ path: string; caption: string; start: number; end: number }> = [];
  for (let i = 0; i < content.length - 1; i++) {
    if (content[i] !== '!' || content[i + 1] !== '[') continue;
    let escapes = 0;
    for (let before = i - 1; before >= 0 && content[before] === '\\'; before--) escapes++;
    if (escapes % 2) continue;
    let end = i + 2, depth = 1;
    while (end < content.length && depth) {
      if (content[end] === '\\') { end += 2; continue; }
      if (content[end] === '[') depth++;
      if (content[end] === ']') depth--;
      end++;
    }
    if (depth) throw imageSyntax();
    const destination = /^\(\s*(?:<([^<>\s]+)>|([^\s()]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?\s*\)/.exec(content.slice(end));
    if (!destination) throw imageSyntax();
    images.push({ path: destination[1] ?? destination[2]!, caption: content.slice(i + 2, end - 1), start: i, end: end + destination[0].length });
  }
  return images;
}

function isWithin(root: string, path: string): boolean { const rel = relative(resolve(root), resolve(path)); return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); }
function invalid(): DomainError { return new DomainError('validation_error', m.srv_moodboard_invalid()); }
function notFound(): DomainError { return new DomainError('not_found', m.srv_moodboard_not_found()); }
function conflict(): DomainError { return new DomainError('version_conflict', m.srv_moodboard_conflict()); }
function stale(): DomainError { return new DomainError('version_conflict', m.srv_moodboard_stale()); }
function permission(): DomainError { return new DomainError('forbidden', m.srv_moodboard_permission()); }
function fileInvalid(): DomainError { return new DomainError('forbidden_path', m.srv_moodboard_file_invalid()); }
function imageSyntax(): DomainError { return new DomainError('validation_error', m.srv_moodboard_image_syntax()); }
function tooLarge(): DomainError { return new DomainError('payload_too_large', m.srv_moodboard_file_too_large()); }

/** Every new component stays under the trusted base, and existing symlinks are refused. */
async function safeDirectories(base: string, subpath: string): Promise<string> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const info = await lstat(base);
  if (!info.isDirectory() || info.isSymbolicLink()) throw fileInvalid();
  const realBase = await realpath(base);
  let cursor = realBase;
  for (const segment of subpath.split(/[\\/]/).filter(Boolean)) {
    if (segment === '.' || segment === '..') throw fileInvalid();
    cursor = join(cursor, segment);
    try { await mkdir(cursor, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = await lstat(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !isWithin(realBase, await realpath(cursor))) throw fileInvalid();
  }
  return cursor;
}
async function immutableWrite(path: string, bytes: Buffer): Promise<void> {
  const verify = async () => {
    const existing = await safeRead(dirname(path), path.split(sep).at(-1)!, Math.max(bytes.length, 1));
    if (!existing.equals(bytes)) throw new DomainError('conflict', m.srv_moodboard_projection_conflict());
  };
  try { await verify(); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // A hard link publishes the completed temporary file atomically and never overwrites an
  // existing package file. Concurrent readers therefore cannot observe a partial write.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o400 });
    try { await link(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; await verify(); }
  } finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); }
}

async function safeRead(base: string, path: string, limit: number): Promise<Buffer> {
  if (isAbsolute(path) || path.split(/[\\/]/).some((part) => part === '..' || part === '.')) throw fileInvalid();
  const realBase = await realpath(base);
  if ((await lstat(base)).isSymbolicLink()) throw fileInvalid();
  const target = join(base, path), realTarget = await realpath(target);
  if (!isWithin(realBase, realTarget)) throw fileInvalid();
  let cursor = base;
  for (const segment of path.split('/')) { cursor = join(cursor, segment); if ((await lstat(cursor)).isSymbolicLink()) throw fileInvalid(); }
  const expected = await lstat(target, { bigint: true });
  if (!expected.isFile() || expected.isSymbolicLink()) throw fileInvalid();
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > BigInt(limit)) throw tooLarge();
    // O_NOFOLLOW covers only the last component. A parent swapped just for open can return
    // another file descriptor even after the original path has been restored. Compare the
    // opened inode/device before reading any bytes, and re-check the current path identity.
    if (await realpath(target) !== realTarget || await realpath(base) !== realBase) throw fileInvalid();
    const current = await lstat(target, { bigint: true });
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.dev !== current.dev || stat.ino !== current.ino
      || current.isSymbolicLink()) throw fileInvalid();
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= limit) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > limit) throw tooLarge();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, size);
  } finally { await file.close(); }
}
