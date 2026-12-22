/**
 * The project's go-live rules (design §4): one Knowledge Base document with the fixed key
 * `project:operations`, in plain words, which says what may go live on its own. Orqestria writes its
 * starter text once, in the language of the request that creates it (the caller sets it with
 * withLocale); from then on it is the person's text, kept as it is. The Knowledge Base keeps it apart
 * (knowledge.ts, OPERATIONS_KEY): agents cannot write it, no task's context takes it, and a revision of
 * it makes no work stale.
 */
import { m } from '@orqestria/i18n';
import { OPERATIONS_KEY, OPERATIONS_MAX_CHARS, type KnowledgeDocument, type KnowledgeStore } from '../knowledge.ts';

export const RULES_MAX_CHARS = OPERATIONS_MAX_CHARS;

/** The project's rules document; written with the starter text the first time, as the person's own (protected). */
export function ensureRulesDocument(knowledge: KnowledgeStore, projectId: string, actor: string): KnowledgeDocument {
  const found = knowledge.list(projectId).find((doc) => doc.canonicalKey === OPERATIONS_KEY);
  if (found) return found;
  return knowledge.createDocument({
    projectId, canonicalKey: OPERATIONS_KEY, docType: 'note', title: m.srv_publish_golive_rules_title(), content: m.srv_publish_golive_rules_starter(),
  }, actor).document;
}

/** The rules as they read now, or null while the project has no rules document. */
export function rulesText(knowledge: KnowledgeStore, projectId: string): { documentId: string; version: number; text: string } | null {
  const doc = knowledge.list(projectId).find((candidate) => candidate.canonicalKey === OPERATIONS_KEY);
  const latest = doc ? knowledge.latestContent(doc.id) : null;
  return doc && latest ? { documentId: doc.id, version: latest.version, text: latest.content } : null;
}
