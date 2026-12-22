/**
 * Knowledge graph of a project — ContentTrail's knowledge map (resources/views/ads/knowledge-bases/
 * graph.blade.php: center → pillars → documents → topics) built from what Orqestria records:
 *
 * - the project in the middle, one node per document type, the documents under their type;
 * - topics: the most characteristic words of each document's current revision (term frequency
 *   weighted by how few documents use the word); a topic two documents share links them;
 * - work items: the one a document was written for, the ones whose phases read it (attempt
 *   context refs) or that pinned it; a link is stale while the work item built on an older version;
 * - "built on": the documents the phase that wrote a revision read (provenance contextRefs).
 *
 * Deterministic and read-only. Layout and colors are the UI's.
 */
import type { Db } from './db.ts';
import type { DocType, KnowledgeStore } from './knowledge.ts';
import type { ProjectRegistry } from './projects.ts';
import { createHash } from 'node:crypto';

export type GraphNodeKind = 'project' | 'doc_type' | 'document' | 'topic' | 'work_item' | 'source' | 'decision';
export type GraphRelation = 'has_type' | 'contains' | 'mentions' | 'written_for' | 'read_by' | 'pinned_by' | 'built_on' | 'parent' | 'source_of' | 'supersedes';

export interface KnowledgeGraphNode {
  id: string;
  kind: GraphNodeKind;
  label: string;
  /** Visual weight on ContentTrail's scale: project 32, types 16, documents 8–14, topics and work items 4–8. */
  size: number;
  /** The document (document nodes) or work item (work item nodes) the node opens. */
  ref?: string;
  docType?: DocType;
  meta: Record<string, string | number | boolean | null>;
}

export interface KnowledgeGraphEdge {
  from: string;
  to: string;
  relation: GraphRelation;
  /** 0–1: how strongly the layout pulls the two nodes together. */
  strength: number;
  /** The work item built on an older version of the document. */
  stale?: boolean;
}

export interface KnowledgeGraph {
  projectId: string;
  documents: number;
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
}

const MAX_WORK_ITEMS = 80;

export interface KnowledgeGraphDeps {
  db: Db;
  knowledge: KnowledgeStore;
  projects: ProjectRegistry;
}

export function buildKnowledgeGraph(deps: KnowledgeGraphDeps, projectId: string): KnowledgeGraph {
  const { db, knowledge } = deps;
  const project = deps.projects.get(projectId);
  const docs = knowledge.list(projectId).filter((d) => d.status !== 'superseded');
  const nodes = new Map<string, KnowledgeGraphNode>();
  const edges = new Map<string, KnowledgeGraphEdge>();
  const addNode = (node: KnowledgeGraphNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  const link = (from: string, to: string, relation: GraphRelation, strength: number, stale = false) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const key = `${from}|${to}|${relation}`;
    const existing = edges.get(key);
    if (existing) {
      if (stale) existing.stale = true;
      return;
    }
    edges.set(key, { from, to, relation, strength, ...(stale ? { stale: true } : {}) });
  };

  addNode({ id: 'project', kind: 'project', label: project.name, size: 32, meta: { documents: docs.length } });

  // Types and documents
  const docTypes = new Map<DocType, number>();
  for (const doc of docs) docTypes.set(doc.docType, (docTypes.get(doc.docType) ?? 0) + 1);
  for (const [docType, count] of docTypes) {
    addNode({ id: `type:${docType}`, kind: 'doc_type', label: docType, size: 16, docType, meta: { documents: count } });
    link('project', `type:${docType}`, 'has_type', 1);
  }
  const current = new Map((db.prepare(`
    SELECT r.document_id, r.content, r.provenance FROM knowledge_revisions r
    JOIN knowledge_documents d ON d.id = r.document_id AND r.version = d.current_version
    WHERE d.project_id = ?
  `).all(projectId) as Array<{ document_id: string; content: string; provenance: string }>).map((r) => [r.document_id, r]));
  for (const doc of docs) {
    const length = current.get(doc.id)?.content.length ?? 0;
    addNode({
      id: `doc:${doc.id}`,
      kind: 'document',
      label: doc.title,
      size: Math.round(8 + Math.min(6, Math.log2(1 + length / 800) * 1.5)),
      ref: doc.id,
      docType: doc.docType,
      meta: {
        purpose: knowledge.metadata(doc.id).purpose,
        freshness: knowledge.metadata(doc.id).freshness,
        version: doc.currentVersion,
        status: doc.status,
        updatedAt: doc.updatedAt,
        humanProtected: doc.humanProtected,
        pendingProposals: doc.pendingProposals,
        staleWorkItems: doc.staleWorkItems,
      },
    });
    link(`type:${doc.docType}`, `doc:${doc.id}`, 'contains', 0.9);
  }

  // Topics and dependencies are explicit revision metadata, never guesses from prose.
  const topics = new Map<string, string[]>();
  for (const doc of docs) {
    const metadata = knowledge.metadata(doc.id);
    for (const topic of metadata.topics ?? []) topics.set(topic, [...(topics.get(topic) ?? []), doc.id]);
    for (const source of metadata.sources) {
      if (source.kind === 'document') { link(`doc:${doc.id}`, `doc:${source.documentId}`, 'source_of', 0.8); continue; }
      const id = `source:${createHash('sha256').update(JSON.stringify(source)).digest('hex')}`;
      addNode({ id, kind:'source', label:source.kind === 'repository' ? source.path ?? source.commit : source.url, size:5, meta:{kind:source.kind} });
      link(`doc:${doc.id}`,id,'source_of',0.8);
    }
  }
  for (const [topic, ids] of topics) {
    addNode({id:`topic:${topic}`,kind:'topic',label:topic,size:Math.min(8,4+ids.length),meta:{documents:ids.length}});
    for(const id of ids) link(`doc:${id}`,`topic:${topic}`,'mentions',0.45);
  }
  const decisions = knowledge.decisions.list(projectId);
  for (const decision of decisions) {
    addNode({id:`decision:${decision.id}`,kind:'decision',label:decision.questionId,size:6,ref:decision.documentId,meta:{lifecycle:decision.lifecycle,version:decision.version}});
    link(`decision:${decision.id}`,`doc:${decision.documentId}`,'source_of',0.8);
  }
  for (const decision of decisions) if (decision.supersedes) link(`decision:${decision.id}`,`decision:${decision.supersedes}`,'supersedes',0.8);

  // Work items: written for, read by (attempt context), pinned by; stale while built on an older version.
  const reads = db.prepare(`
    SELECT r.work_item_id AS work_item_id, json_extract(j.value, '$.documentId') AS document_id
    FROM phase_attempts pa JOIN runs r ON r.id = pa.run_id, json_each(pa.context_refs) j
    WHERE r.project_id = ? AND (json_extract(j.value, '$.complete') = 1 OR json_array_length(json_extract(j.value, '$.deliveredSectionIds')) > 0) GROUP BY 1, 2
  `).all(projectId) as Array<{ work_item_id: string; document_id: string }>;
  reads.push(...db.prepare(`SELECT r.work_item_id, json_extract(k.manifest,'$.documentId') AS document_id
    FROM knowledge_reads k JOIN phase_attempts a ON a.id=k.attempt_id JOIN runs r ON r.id=a.run_id
    WHERE k.project_id=? AND json_extract(k.manifest,'$.deliveredChars')>0 AND json_extract(k.manifest,'$.documentId') IS NOT NULL`).all(projectId) as Array<{work_item_id:string;document_id:string}>);
  const pins = db.prepare(`
    SELECT w.id AS work_item_id, j.value AS document_id FROM work_items w, json_each(w.pinned_document_ids) j
    WHERE w.project_id = ? AND w.deleted_at IS NULL
  `).all(projectId) as Array<{ work_item_id: string; document_id: string }>;
  const stale = new Set(knowledge.staleInProject(projectId).map((f) => `${f.workItemId}|${f.documentId}`));
  const wanted = [...new Set([
    ...docs.flatMap((d) => (d.workItemId ? [d.workItemId] : [])),
    ...reads.map((r) => r.work_item_id),
    ...pins.map((p) => p.work_item_id),
    ...[...stale].map((key) => key.split('|')[0]!),
  ])].slice(0, MAX_WORK_ITEMS);
  const items = db.prepare(`
    SELECT id, parent_id, type, title, state, archived_at FROM work_items
    WHERE project_id = ? AND deleted_at IS NULL AND (id IN (SELECT value FROM json_each(?)) OR id IN (
      SELECT parent_id FROM work_items WHERE id IN (SELECT value FROM json_each(?))))
    ORDER BY created_at
  `).all(projectId, JSON.stringify(wanted), JSON.stringify(wanted)) as Array<{ id: string; parent_id: string | null; type: string; title: string; state: string; archived_at: string | null }>;
  for (const item of items) {
    addNode({ id: `wi:${item.id}`, kind: 'work_item', label: item.title, size: item.type === 'epic' ? 8 : 6, ref: item.id, meta: { type: item.type, state: item.state, archived: item.archived_at !== null } });
  }
  for (const item of items) if (item.parent_id) link(`wi:${item.parent_id}`, `wi:${item.id}`, 'parent', 0.7);
  for (const doc of docs) if (doc.workItemId) link(`doc:${doc.id}`, `wi:${doc.workItemId}`, 'written_for', 0.8, stale.has(`${doc.workItemId}|${doc.id}`));
  for (const r of reads) link(`doc:${r.document_id}`, `wi:${r.work_item_id}`, 'read_by', 0.5, stale.has(`${r.work_item_id}|${r.document_id}`));
  for (const p of pins) link(`doc:${p.document_id}`, `wi:${p.work_item_id}`, 'pinned_by', 0.6, stale.has(`${p.work_item_id}|${p.document_id}`));
  for (const key of stale) {
    const [workItemId, documentId] = key.split('|') as [string, string];
    link(`doc:${documentId}`, `wi:${workItemId}`, 'read_by', 0.5, true);
  }

  // Built on: the documents the writing phase read.
  for (const doc of docs) {
    const raw = current.get(doc.id)?.provenance;
    const refs = raw ? (JSON.parse(raw) as { contextRefs?: unknown }).contextRefs : undefined;
    if (!Array.isArray(refs)) continue;
    for (const ref of refs as Array<{ documentId?: unknown }>) {
      if (typeof ref?.documentId === 'string') link(`doc:${doc.id}`, `doc:${ref.documentId}`, 'built_on', 0.6);
    }
  }

  return { projectId, documents: docs.length, nodes: [...nodes.values()], edges: [...edges.values()] };
}
