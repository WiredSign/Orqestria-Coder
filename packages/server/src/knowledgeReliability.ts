/** Source evidence is host-owned. Approval and semantic correctness are independent of it. */
import { createHash } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { Db } from './db.ts';
import { now } from './db.ts';
import { DomainError } from './errors.ts';
import { gitSync } from './git.ts';

export type KnowledgePurpose = 'reference' | 'decision_record' | 'observation' | 'development_log' | 'unclassified';
export type KnowledgeFreshness = 'current' | 'needs_review' | 'unknown';
export type KnowledgeSourceRef =
  | { kind: 'repository'; commit: string; path?: string; blob?: string }
  | { kind: 'document'; documentId: string; version: number }
  | { kind: 'external'; url: string };
export interface KnowledgeMetadataInput {
  purpose: KnowledgePurpose;
  sources: KnowledgeSourceRef[];
  summary?: string;
  topics?: string[];
  owner?: 'knowledge' | 'repository';
}
export interface KnowledgeMetadata extends KnowledgeMetadataInput {
  freshness: KnowledgeFreshness;
  scope: { kind: 'project' } | { kind: 'work_item'; workItemId: string };
  verifiedAt: string | null;
  verifiedBy: string | null;
  changedSources: KnowledgeSourceRef[];
}
export interface KnowledgeCurrentState {
  defaultBranch: string; commit: string | null; published: 'unknown'; active: 'unknown';
}
interface RevisionEvidence {
  project_id: string; work_item_id: string | null; current_version: number; version: number;
  provenance: string; created_at: string; metadata: string | null; verified_at: string | null; verified_by: string | null;
}

export class KnowledgeEvidence {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  currentState(projectId: string): KnowledgeCurrentState {
    const project = this.project(projectId);
    const commit = gitSync(project.repo_path, ['rev-parse', '--verify', `refs/heads/${project.default_branch}^{commit}`])?.trim() || null;
    return { defaultBranch: project.default_branch, commit, published: 'unknown', active: 'unknown' };
  }

  capture(documentId: string, visited = new Set<string>(), memo = new Map<string, { sources: KnowledgeSourceRef[]; fingerprint: string }>()): { sources: KnowledgeSourceRef[]; fingerprint: string } {
    const cached = memo.get(documentId); if (cached) return cached;
    const row = this.db.prepare('SELECT project_id FROM knowledge_documents WHERE id=?').get(documentId) as { project_id: string } | undefined;
    if (!row) throw this.invalid();
    const state = this.currentState(row.project_id), meta = this.metadata(documentId, undefined, state);
    if (visited.has(documentId) || visited.size >= 30) return { sources: meta.sources, fingerprint: 'incomplete:' + documentId };
    const next = visited; next.add(documentId);
    const sources = meta.sources.length ? meta.sources : state.commit ? [{ kind: 'repository' as const, commit: state.commit }] : [];
    const basis: unknown[] = [];
    const captured = sources.map(source => {
      if (source.kind === 'repository') {
        const blob = source.path && state.commit ? gitSync(this.project(row.project_id).repo_path, ['rev-parse', '--verify', `${state.commit}:${source.path}`])?.trim() : undefined;
        basis.push({ kind: source.kind, path: source.path, value: source.path ? blob ?? null : state.commit });
        return state.commit && (!source.path || blob) ? { ...source, commit: state.commit, ...(blob ? { blob } : {}) } : source;
      }
      if (source.kind === 'document') {
        const doc = this.db.prepare('SELECT current_version FROM knowledge_documents WHERE id=? AND project_id=?').get(source.documentId, row.project_id) as { current_version: number } | undefined;
        basis.push({ kind: source.kind, id: source.documentId, version: doc?.current_version ?? null,
          dependency: doc ? this.capture(source.documentId, next, memo).fingerprint : null,
          flags: this.db.prepare("SELECT id,version,reason,flagged_at FROM knowledge_outdated WHERE document_id=? AND state='open' ORDER BY id").all(source.documentId) });
        return doc ? { ...source, version: doc.current_version } : source;
      }
      basis.push(source); return source;
    });
    const encoded = JSON.stringify(basis);
    const result = { sources: captured, fingerprint: (encoded.includes('incomplete:') ? 'incomplete:' : '') + createHash('sha256').update(encoded).digest('hex') };
    memo.set(documentId, result); return result;
  }

  /** A captured source is immutable; checking it only reads local Git/SQLite, never starts work. */
  metadata(documentId: string, version?: number, state?: KnowledgeCurrentState, visited = new Set<string>()): KnowledgeMetadata {
    const row = this.db.prepare(`SELECT d.project_id, d.work_item_id, d.current_version, r.version, r.provenance, r.created_at,
      e.metadata, e.verified_at, e.verified_by FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id=d.id
      LEFT JOIN knowledge_revision_metadata e ON e.document_id=d.id AND e.version=r.version
      WHERE d.id=? AND r.version=COALESCE(?,d.current_version)`).get(documentId, version ?? null) as RevisionEvidence | undefined;
    if (!row) {
      const empty = this.db.prepare('SELECT current_version,work_item_id FROM knowledge_documents WHERE id=?').get(documentId) as {current_version:number;work_item_id:string|null} | undefined;
      if (empty?.current_version === 0 && (version === undefined || version === 0)) return { purpose: 'unclassified', owner: 'knowledge', freshness: 'unknown', sources: [], changedSources: [], verifiedAt: null, verifiedBy: null,
        scope: empty.work_item_id ? { kind: 'work_item', workItemId: empty.work_item_id } : { kind: 'project' } };
      throw new DomainError('not_found', m.srv_core_document_not_found());
    }
    const provenance = JSON.parse(row.provenance) as Record<string, unknown>;
    const inferred = this.legacy(provenance);
    const meta: KnowledgeMetadataInput = row.metadata ? JSON.parse(row.metadata) : inferred;
    const current = state ?? this.currentState(row.project_id);
    const next = new Set(visited); next.add(`${documentId}:${row.version}`);
    const checks = meta.sources.map(source => this.freshness(row.project_id, source, current, next));
    const flagged = this.db.prepare("SELECT 1 FROM knowledge_outdated WHERE document_id=? AND state='open' LIMIT 1").get(documentId);
    const changedSources = meta.sources.filter((_, i) => checks[i] === 'needs_review');
    const freshness = flagged || changedSources.length || row.version !== row.current_version ? 'needs_review'
      : checks.length && checks.every(check => check === 'current') && (row.verified_at || !row.metadata) ? 'current' : 'unknown';
    return { ...meta, owner: meta.owner ?? 'knowledge', freshness, changedSources,
      scope: row.work_item_id ? { kind: 'work_item', workItemId: row.work_item_id } : { kind: 'project' },
      verifiedAt: row.verified_at, verifiedBy: row.verified_by };
  }

  validate(projectId: string, documentId: string, input: KnowledgeMetadataInput): void {
    const sources = input.sources;
    if (sources.length > 100 || (input.summary?.length ?? 0) > 4000 || (input.topics?.length ?? 0) > 20) throw this.invalid();
    for (const source of sources) {
      if (source.kind === 'document') {
        if (!this.db.prepare('SELECT 1 FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id=d.id WHERE d.id=? AND d.project_id=? AND r.version=?').get(source.documentId, projectId, source.version)) throw this.invalid();
        if (source.documentId === documentId) throw this.invalid();
      } else if (source.kind === 'repository') {
        // keyword-ok: Git object IDs and repository paths are machine data, never prose routing.
        if (!/^[a-f0-9]{40,64}$/.test(source.commit) || (source.blob && !/^[a-f0-9]{40,64}$/.test(source.blob)) || (source.path && (source.path.startsWith('/') || source.path.split('/').includes('..') || source.path.includes('\0')))) throw this.invalid();
        const repo = this.project(projectId).repo_path;
        if (gitSync(repo, ['rev-parse', '--verify', `${source.commit}^{commit}`])?.trim() !== source.commit) throw this.invalid();
        if (source.path && (!source.blob || gitSync(repo, ['rev-parse', '--verify', `${source.commit}:${source.path}`])?.trim() !== source.blob)) throw this.invalid();
      } else if (source.kind !== 'external') throw this.invalid();
    }
  }

  /** Only trusted write points supply this input. No caller/model may set verifier/time/freshness. */
  save(projectId: string, documentId: string, version: number, input: KnowledgeMetadataInput, actor: string, verified = true): void {
    this.validate(projectId, documentId, input);
    this.db.prepare('INSERT INTO knowledge_revision_metadata(document_id,version,metadata,verified_at,verified_by) VALUES(?,?,?,?,?)')
      .run(documentId, version, JSON.stringify(input), input.sources.length && verified ? now() : null, input.sources.length && verified ? actor : null);
  }

  private freshness(projectId: string, source: KnowledgeSourceRef, state: KnowledgeCurrentState, visited: Set<string>): KnowledgeFreshness {
    if (source.kind === 'external') return 'unknown';
    if (source.kind === 'document') {
      const doc = this.db.prepare('SELECT current_version FROM knowledge_documents WHERE id=? AND project_id=?').get(source.documentId, projectId) as { current_version: number } | undefined;
      if(!doc) return 'unknown';
      if(doc.current_version !== source.version) return 'needs_review';
      if(visited.has(`${source.documentId}:${source.version}`) || visited.size>=30) return 'unknown';
      return this.metadata(source.documentId,source.version,state,visited).freshness;
    }
    if (!state.commit) return 'unknown';
    if (!source.path) return source.commit === state.commit ? 'current' : 'needs_review';
    const blob = gitSync(this.project(projectId).repo_path, ['rev-parse', '--verify', `${state.commit}:${source.path}`])?.trim();
    return !source.blob ? 'unknown' : blob === source.blob ? 'current' : 'needs_review';
  }

  private legacy(provenance: Record<string, unknown>): KnowledgeMetadataInput {
    const purpose: KnowledgePurpose = provenance.source === 'hub_scan' ? 'reference'
      : provenance.source === 'run_observation' ? 'observation'
      : provenance.source === 'integration' ? 'development_log'
      : provenance.source === 'hub_decision' || provenance.source === 'review_decision' ? 'decision_record' : 'unclassified';
    // keyword-ok: validate the machine provenance Git ID, not authored text.
    const sources: KnowledgeSourceRef[] = provenance.source === 'hub_scan' && typeof provenance.headSha === 'string' && /^[a-f0-9]{40,64}$/.test(provenance.headSha)
      ? [{ kind: 'repository', commit: provenance.headSha }] : [];
    return { purpose, sources };
  }
  private project(projectId: string): { repo_path: string; default_branch: string } {
    const row = this.db.prepare('SELECT repo_path,default_branch FROM projects WHERE id=?').get(projectId) as { repo_path: string; default_branch: string } | undefined;
    if (!row) throw this.invalid();
    return row;
  }
  private invalid(): DomainError { return new DomainError('validation_error', m.srv_knowledge_source_invalid()); }
}
