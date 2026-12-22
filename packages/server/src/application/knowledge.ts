import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { DOC_TYPES, isAgentReadableKnowledge, type KnowledgeDocument, type KnowledgeProposal, type KnowledgeStore } from '../knowledge.ts';
import { isLessonsKey } from '../learning/lessons.ts';
import { agentKnowledgeMetadata, agentKnowledgeMetadataSchema } from '../knowledgeTools.ts';
import { applicationOperation, type ApplicationOperationContext } from './agentMcp.ts';
import { listPage, listPageSchema, textPage, textPageSchema } from './paging.ts';

const id = z.string().min(1).max(200);
const version = z.number().int().positive();
const documentId = { documentId: id };
const docType = z.enum(DOC_TYPES);
const proposalState = z.enum(['pending', 'accepted', 'rejected']);
const content = z.string().min(1).max(200_000);
const writeFields = { content, metadata: agentKnowledgeMetadataSchema.optional() };
const writeSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('create'), expectedVersion: z.literal(0), ...writeFields,
    // keyword-ok: reserved canonical key syntax, not authored prose.
    canonicalKey: z.string().max(200).regex(/^agent-note:[a-z0-9][a-z0-9_-]*$/),
    docType, title: z.string().trim().min(1).max(200),
  }).strict(),
  z.object({ operation: z.literal('update'), expectedVersion: version, ...documentId, ...writeFields }).strict(),
]);

function document(store: KnowledgeStore, projectId: string, id: string) {
  const found = store.getDocument(id);
  if (found.projectId !== projectId || !isAgentReadableKnowledge(found)) throw new DomainError('not_found', m.srv_core_document_not_found());
  return found;
}

function documentSummary(doc: KnowledgeDocument, visible: Set<string>) {
  return { id: doc.id, canonicalKey: doc.canonicalKey, docType: doc.docType, title: doc.title, status: doc.status,
    currentVersion: doc.currentVersion, humanProtected: doc.humanProtected, workItemId: doc.workItemId && visible.has(doc.workItemId) ? doc.workItemId : null,
    createdAt: doc.createdAt, updatedAt: doc.updatedAt };
}

function proposalSummary(proposal: KnowledgeProposal) {
  return { id: proposal.id, baseVersion: proposal.baseVersion, contentHash: proposal.contentHash, totalChars: proposal.content.length,
    state: proposal.state, createdAt: proposal.createdAt, decidedAt: proposal.decidedAt };
}

function reservedDocument(doc: KnowledgeDocument) {
  const key = doc.canonicalKey;
  return doc.docType === 'devlog' || isLessonsKey(key) || ['project:', 'repository:', 'operations:', 'design:', 'decision:', 'devlog:', 'learning:', 'experience:', 'host:', 'system:']
    .some(prefix => key.startsWith(prefix));
}

function write(store: KnowledgeStore, input: z.infer<typeof writeSchema>, ctx: ApplicationOperationContext) {
  const { projectId, agentId, owner, binding } = ctx.authority;
  const workItemId = owner.type === 'work_item' ? owner.workItemId : null;
  const doc = input.operation === 'update' ? store.getDocument(input.documentId) : null;
  if (doc && (doc.projectId !== projectId || (workItemId && doc.workItemId && doc.workItemId !== workItemId))) {
    throw new DomainError('not_found', m.srv_core_document_not_found());
  }
  if ((doc && reservedDocument(doc)) || (input.operation === 'create' && input.docType === 'devlog')) {
    throw new DomainError('forbidden', m.srv_knowledge_agent_managed_document());
  }
  const target = input.operation === 'create' ? input : doc!;
  if (input.operation === 'create') {
    const existing = store.documentByKey(projectId, input.canonicalKey);
    if (existing) throw new DomainError('version_conflict', m.srv_core_document_version_conflict({ current: existing.currentVersion, expected: 0 }));
  }

  // All preparation and the store transaction are synchronous. Never yield between this check and the write.
  ctx.assertCurrent();
  const result = store.writeRevision({
    projectId, actor: `agent:${agentId}`, workItemId, canonicalKey: target.canonicalKey, docType: target.docType, title: target.title,
    content: input.content, expectedVersion: input.expectedVersion, metadata: input.metadata, sourceVerified: false,
    provenance: {
      source: 'application_agent', agentId, workItemId,
      ...(binding.kind === 'chat' ? { conversationId: binding.conversationId, messageId: binding.messageId, userMessageId: binding.userMessageId }
        : { leadAgentId: agentId, runId: binding.runId, attemptId: binding.attemptId, executionId: binding.executionId }),
    },
  });
  const resultDocument = { documentId: result.document.id, canonicalKey: result.document.canonicalKey, version: result.document.currentVersion };
  if (result.proposal) return { ...resultDocument, outcome: 'proposed', proposalId: result.proposal.id, baseVersion: result.proposal.baseVersion };
  if (!result.revision) throw new DomainError('internal_error', m.srv_application_failed());
  return { ...resultDocument, outcome: result.changed ? 'written' : 'unchanged', revisionId: result.revision.id };
}

export function knowledgeApplicationOperations(store: KnowledgeStore) {
  return [
    applicationOperation({
      name: 'list_project_knowledge', readOnly: true, readOnlyEffect: true,
      description: 'List project knowledge documents and protection status. Follow nextOffset with snapshotHash. For revision text, use read_knowledge on the Roadmap server.',
      schema: z.object({ docType: docType.optional(), ...listPageSchema.shape }).strict(),
      execute: ({ docType, ...page }, ctx) => {
        const { projectId } = ctx.authority;
        const visible = ctx.visibleWorkItemIds();
        const items = store.list(projectId, { docType }).filter(isAgentReadableKnowledge)
          .map(doc => documentSummary(doc, visible))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        return listPage(items, page, { projectId, docType });
      },
    }),
    applicationOperation({
      name: 'read_project_knowledge_metadata', readOnly: true, readOnlyEffect: true,
      description: 'Read source, ownership, freshness and protection metadata of a project document at an exact version, or its latest version.',
      schema: z.object({ ...documentId, version: version.optional() }).strict(),
      execute: ({ documentId, version }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const selected = version ?? doc.currentVersion;
        const { scope: _scope, ...metadata } = agentKnowledgeMetadata(store.metadata(doc.id, selected));
        return { document: documentSummary(doc, ctx.visibleWorkItemIds()), version: selected, metadata };
      },
    }),
    applicationOperation({
      name: 'list_knowledge_revisions', readOnly: true, readOnlyEffect: true,
      description: 'List all versions and their available work and lead relationships. Follow nextOffset with snapshotHash. For complete revision text, use read_knowledge with documentId and version on the Roadmap server.',
      schema: z.object({ ...documentId, ...listPageSchema.shape }).strict(),
      execute: ({ documentId, ...page }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const visible = ctx.visibleWorkItemIds();
        const rows = store.revisionsWithLinks(doc.id).map(({ id, version, contentHash, content, createdAt, links }) => ({
          id, version, contentHash, totalChars: content.length, createdAt,
          workItem: links.workItem && visible.has(links.workItem.id) ? links.workItem : null,
          leadAgent: links.leadAgent ? { id: links.leadAgent.id, name: links.leadAgent.name, provider: links.leadAgent.provider } : null,
        }));
        return listPage(rows, page, { projectId: doc.projectId, documentId });
      },
    }),
    applicationOperation({
      name: 'list_knowledge_proposals', readOnly: true, readOnlyEffect: true,
      description: 'List stored document proposals and their base versions. Follow nextOffset with snapshotHash. Use read_knowledge_proposal for the full proposed text.',
      schema: z.object({ ...documentId, state: proposalState.optional(), ...listPageSchema.shape }).strict(),
      execute: ({ documentId, state, ...page }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const rows = store.proposals(doc.id, state).map(proposalSummary)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
        return listPage(rows, page, { projectId: doc.projectId, documentId, state });
      },
    }),
    applicationOperation({
      name: 'read_knowledge_proposal', readOnly: true, readOnlyEffect: true,
      description: 'Read stored proposed text. Concatenate pages using nextOffset and contentHash. A pending proposal is not an approved revision.',
      schema: z.object({ ...documentId, proposalId: id, ...textPageSchema.shape }).strict(),
      execute: ({ documentId, proposalId, ...page }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const proposal = store.proposal(doc.id, proposalId);
        return { proposal: proposalSummary(proposal), ...textPage(proposal.content, page) };
      },
    }),
    applicationOperation({
      name: 'read_knowledge_diff', readOnly: true, readOnlyEffect: true,
      description: 'Read the existing line diff between exact revisions or an exact revision and proposal. Concatenate text pages with nextOffset and contentHash to reconstruct the JSON hunk array. sourceTruncated denotes the store’s large-diff whole-text fallback.',
      schema: z.object({ ...documentId, fromVersion: version, to: z.union([z.object({ version }).strict(), z.object({ proposalId: id }).strict()]), ...textPageSchema.shape }).strict(),
      execute: ({ documentId, fromVersion, to, ...page }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const diff = store.diff(doc.id, fromVersion, 'version' in to ? to.version : to);
        return { fromVersion, to, added: diff.added, removed: diff.removed, sourceTruncated: diff.truncated, ...textPage(JSON.stringify(diff.hunks), page) };
      },
    }),
    applicationOperation({
      name: 'list_knowledge_relationships', readOnly: true, readOnlyEffect: true,
      description: 'List a document’s recorded document sources, visible task association and unresolved stale/outdated flags. Follow nextOffset with snapshotHash.',
      schema: z.object({ ...documentId, ...listPageSchema.shape }).strict(),
      execute: ({ documentId, ...page }, ctx) => {
        const doc = document(store, ctx.authority.projectId, documentId);
        const visible = ctx.visibleWorkItemIds();
        const sources = store.metadata(doc.id).sources.filter(source => source.kind === 'document');
        const rows = [
          ...(doc.workItemId && visible.has(doc.workItemId) ? [{ kind: 'written_for', workItemId: doc.workItemId }] : []),
          ...sources.map(source => ({ kind: 'document_source', documentId: source.documentId, version: source.version })),
          ...store.staleForDocument(doc.id).filter(flag => visible.has(flag.workItemId)).sort((a, b) => a.id.localeCompare(b.id))
            .map(flag => ({ kind: 'stale', id: flag.id, workItemId: flag.workItemId, usedVersion: flag.usedVersion, currentVersion: flag.currentVersion, flaggedAt: flag.flaggedAt })),
          ...store.outdatedFor(doc.id).filter(flag => !flag.workItemId || visible.has(flag.workItemId)).sort((a, b) => a.id.localeCompare(b.id))
            .map(flag => ({ kind: 'outdated', id: flag.id, workItemId: flag.workItemId, version: flag.version, reason: flag.reason, flaggedAt: flag.flaggedAt })),
        ];
        return listPage(rows, page, { projectId: doc.projectId, documentId, version: doc.currentVersion });
      },
    }),
    applicationOperation({
      name: 'write_project_knowledge', readOnly: false,
      description: 'Create a new agent document using an agent-note: canonical key, expectedVersion 0, docType, title and content. Update an existing document by documentId and its current expectedVersion, with content and optional metadata. An update preserves title and type. A protected document yields a pending proposal. Evidence is unverified. Managed documents require their owning workflow.',
      schema: writeSchema,
      available: context => context.binding.kind === 'chat' ? Boolean(context.binding.userMessageId && context.externalOperations)
        : context.binding.role === 'lead' && context.mode === 'workspace_write',
      execute: (input, ctx) => write(store, input, ctx),
    }),
  ];
}
