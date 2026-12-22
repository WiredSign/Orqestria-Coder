import type { DatabaseSync as Db } from 'node:sqlite';

/** Persisted relationships used by the board and task detail navigation. */
export interface WorkItemLinks {
  chatConversationId: string | null;
  roadmap: Array<{ id: string; title: string }>;
  git: boolean;
  documents: Array<{ id: string; title: string }>;
  errors: Array<{ id: string; number: number }>;
  security: Array<{ id: string; title: string }>;
}

/** Read once per project snapshot, without running Git or querying once per card. */
export function projectWorkItemLinks(db: Db, projectId: string): Map<string, WorkItemLinks> {
  const links = new Map<string, WorkItemLinks>();
  const items = db.prepare(`SELECT w.id, c.id AS conversation_id,
    EXISTS(SELECT 1 FROM worktrees t WHERE t.work_item_id = w.id AND t.project_id = w.project_id) AS has_git
    FROM work_items w LEFT JOIN chat_conversations c ON c.id = w.chat_conversation_id AND c.project_id = w.project_id
    WHERE w.project_id = ? AND w.deleted_at IS NULL`).all(projectId) as Array<{ id: string; conversation_id: string | null; has_git: number }>;
  for (const item of items) links.set(item.id, { chatConversationId: item.conversation_id, roadmap: [], git: Boolean(item.has_git), documents: [], errors: [], security: [] });
  const parts = db.prepare(`SELECT l.work_item_id, i.id, i.title FROM roadmap_links l
    JOIN roadmap_items i ON i.id = l.item_id AND i.project_id = l.project_id
    WHERE l.project_id = ? AND i.archived_at IS NULL ORDER BY i.position, i.id`).all(projectId) as Array<{ work_item_id: string; id: string; title: string }>;
  for (const { work_item_id, id, title } of parts) links.get(work_item_id)?.roadmap.push({ id, title });
  // Documents written for the task, revised by it, pinned to it, or actually read by its runs.
  const documents = db.prepare(`WITH related AS (
      SELECT work_item_id, id AS document_id FROM knowledge_documents WHERE project_id = ?
      UNION SELECT json_extract(r.provenance, '$.workItemId'), d.id FROM knowledge_revisions r
        JOIN knowledge_documents d ON d.id = r.document_id WHERE d.project_id = ?
      UNION SELECT w.id, pin.value FROM work_items w, json_each(w.pinned_document_ids) pin WHERE w.project_id = ?
      UNION SELECT r.work_item_id, json_extract(ref.value, '$.documentId') FROM runs r
        JOIN phase_attempts a ON a.run_id = r.id, json_each(a.context_refs) ref WHERE r.project_id = ?
    ) SELECT DISTINCT related.work_item_id, d.id, d.title FROM related
      JOIN knowledge_documents d ON d.id = related.document_id WHERE d.project_id = ? ORDER BY d.title, d.id
    `).all(projectId, projectId, projectId, projectId, projectId) as Array<{ work_item_id: string; id: string; title: string }>;
  for (const { work_item_id, id, title } of documents) links.get(work_item_id)?.documents.push({ id, title });
  const tickets = db.prepare('SELECT work_item_id, id, number FROM error_tickets WHERE project_id = ? ORDER BY number').all(projectId) as Array<{ work_item_id: string; id: string; number: number }>;
  for (const { work_item_id, id, number } of tickets) links.get(work_item_id)?.errors.push({ id, number });
  const findings = db.prepare('SELECT work_item_id, id, title FROM security_findings WHERE project_id = ? ORDER BY created_at, id').all(projectId) as Array<{ work_item_id: string; id: string; title: string }>;
  for (const { work_item_id, id, title } of findings) links.get(work_item_id)?.security.push({ id, title });
  return links;
}
