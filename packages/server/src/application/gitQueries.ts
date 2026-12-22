import { isAbsolute, win32 } from 'node:path';
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { withOfflineGit } from '../git.ts';
import type { CommitAttribution, DevelopmentRef, DevelopmentSummary, DocRef } from '../gitAttribution.ts';
import type { FileChange, LogCommit } from '../gitLog.ts';
import type { GitViewService } from '../gitView.ts';
import type { IntegrationService } from '../integration.ts';
import { isAgentReadableKnowledge, type KnowledgeStore } from '../knowledge.ts';
import type { WorktreeManager } from '../worktrees.ts';
import { applicationOperation, type ApplicationOperationContext } from './agentMcp.ts';
import { safeDiagnostic } from './diagnostics.ts';
import { applicationHash, listPage, listPageSchema, textPage, textPageSchema } from './paging.ts';

const id = z.string().min(1).max(200);
const target = { workItemId: id.optional() };
const sha = z.string().min(1).max(40);
const path = z.string().min(1).max(4096);
const schema = z.discriminatedUnion('section', [
  z.object({ section: z.literal('status'), ...target }).strict(),
  listPageSchema.extend({ section: z.literal('changes'), ...target }),
  listPageSchema.extend({ section: z.literal('graph'), branch: z.string().min(1).max(1024).optional(), ...target }),
  listPageSchema.extend({ section: z.literal('commit'), sha, ...target }),
  textPageSchema.extend({ section: z.literal('diff'), sha: sha.optional(), path, ...target }),
  z.object({ section: z.literal('development'), ...target }).strict(),
  listPageSchema.extend({ section: z.literal('document_development'), documentId: id }),
  listPageSchema.extend({ section: z.literal('integrations'), ...target }),
]);

interface GitQueryDeps {
  git: GitViewService;
  worktrees: WorktreeManager;
  integration: IntegrationService;
  knowledge: KnowledgeStore;
  privateRoot: string;
}

const missingWorktree = () => new DomainError('not_found', m.srv_git_worktree_not_found());
const missingWork = () => new DomainError('not_found', m.srv_work_work_item_not_found());
const missingCommit = () => new DomainError('not_found', m.srv_git_commit_not_found());

function targetWorkItem(ctx: ApplicationOperationContext, requested?: string) {
  const { owner } = ctx.authority;
  return requested ?? (owner.type === 'work_item' ? owner.workItemId : null);
}

function worktreeTarget(worktrees: WorktreeManager, ctx: ApplicationOperationContext, requested?: string) {
  const { owner, projectId } = ctx.authority;
  if (owner.type === 'work_item' && requested !== undefined && requested !== owner.workItemId) throw missingWorktree();
  const workItemId = targetWorkItem(ctx, requested);
  if (workItemId === null) return { scope: undefined, assertTarget: () => ctx.assertCurrent() };
  const worktree = worktrees.forWorkItem(ctx.assertReadableWorkItem(workItemId).id);
  if (!worktree || worktree.projectId !== projectId || worktree.status !== 'active') throw missingWorktree();
  return {
    scope: worktree.id,
    assertTarget() {
      ctx.assertReadableWorkItem(workItemId);
      const current = worktrees.forWorkItem(workItemId);
      if (!current || current.status !== 'active' || current.projectId !== projectId || current.id !== worktree.id
        || current.path !== worktree.path || current.branch !== worktree.branch || current.baseSha !== worktree.baseSha) throw missingWorktree();
    },
  };
}

export function gitApplicationOperation({ git, worktrees, integration, knowledge, privateRoot }: GitQueryDeps) {
  const safe = (value: string) => safeDiagnostic(value, privateRoot);
  const nullable = (value: string | null) => value === null ? null : safe(value);
  const change = (file: FileChange) => ({ path: safe(file.path), status: file.status, ...(file.from === undefined ? {} : { from: safe(file.from) }) });
  const commit = (row: LogCommit, refs: readonly string[]) => ({
    sha: row.sha, parents: row.parents, refs: refs.map(safe), author: safe(row.author), date: row.date,
    subject: safe(row.subject), workItemId: row.workItemId, actor: nullable(row.actor), coAuthors: row.coAuthors.map(safe),
  });
  const development = (row: DevelopmentSummary) => ({
    workItemId: row.workItemId, title: safe(row.title), type: row.type, state: row.state, live: row.live,
  });
  const attribution = (row: CommitAttribution) => ({
    kind: row.kind,
    executions: row.executions.map(execution => ({
      agentId: execution.agent.id, agentName: safe(execution.agent.name), role: execution.role,
      provider: execution.provider, model: nullable(execution.model),
    })),
  });
  const documentRefs = (rows: DocRef[], projectId: string) => {
    const readable = new Set(knowledge.list(projectId).filter(isAgentReadableKnowledge).map(doc => doc.id));
    return rows.filter(row => readable.has(row.documentId)).map(row => ({
      documentId: row.documentId, title: safe(row.title), docType: row.docType, version: row.version, stale: row.stale,
    }));
  };

  return applicationOperation({
    name: 'read_project_git',
    description: 'Read bound project Git status, changes, graph, commit, file diff, development, document development or integrations. Task repository reads only use their own active worktree. Follow nextOffset with snapshotHash or contentHash. sourceLimited identifies an upstream bound.',
    schema, readOnly: true, readOnlyEffect: true, // withOfflineGit: no fetch or push.
    execute(input, ctx) {
      return withOfflineGit(async () => {
        const { projectId, owner } = ctx.authority;
        const { section } = input;
        const scopeKey = { projectId, owner, section };
        if (section === 'document_development') {
          const { documentId, offset, limit, snapshotHash } = input;
          const doc = knowledge.getDocument(documentId);
          if (doc.projectId !== projectId || !isAgentReadableKnowledge(doc)) throw new DomainError('not_found', m.srv_core_document_not_found());
          const visible = ctx.visibleWorkItemIds();
          const { wrote, usedBy } = git.documentDevelopments(documentId);
          const rows = (values: DevelopmentRef[], relation: 'wrote' | 'usedBy') => values.filter(value => visible.has(value.workItemId))
            .map(value => ({ relation, workItemId: value.workItemId, title: safe(value.title), state: value.state }));
          return listPage([...rows(wrote, 'wrote'), ...rows(usedBy, 'usedBy')], { offset, limit, snapshotHash }, { ...scopeKey, documentId });
        }
        const workItemId = targetWorkItem(ctx, input.workItemId);
        if (section === 'development' || section === 'integrations') {
          if (workItemId === null) throw missingWork();
          const work = ctx.assertReadableWorkItem(workItemId);
          if (section === 'development') {
            const row = git.development(projectId, work.id);
            return { development: { ...development(row), description: safe(row.description),
              wrote: documentRefs(row.knowledge.wrote, projectId), builtOn: documentRefs(row.knowledge.builtOn, projectId) } };
          }
          const rows = integration.list(work.id).filter(row => row.projectId === projectId).map(row => ({
            id: row.id, workItemId: row.workItemId, state: row.state, targetBranch: safe(row.targetBranch),
            baseSha: row.baseSha, branchSha: row.branchSha, mergeSha: row.mergeSha, createdAt: row.createdAt,
          }));
          const { offset, limit, snapshotHash } = input;
          return listPage(rows, { offset, limit, snapshotHash }, { ...scopeKey, workItemId });
        }
        const { scope, assertTarget } = worktreeTarget(worktrees, ctx, input.workItemId);
        const scopePage = { ...scopeKey, workItemId, scope };
        try {
          if (section === 'status') {
            const state = await git.scopeStatus(projectId, scope ?? 'checkout');
            assertTarget();
            const totals = scope === undefined ? await git.statusSummary(projectId) : null;
            assertTarget();
            const visible = ctx.visibleWorkItemIds();
            return { workItemId, branch: nullable(state.branch), head: state.head, mergeInProgress: state.mergeInProgress,
              modifiedFiles: totals?.modifiedFiles ?? state.files.length, unmergedBranches: totals?.unmergedBranches ?? null,
              attention: totals?.attention.filter(row => row.workItemId === null || visible.has(row.workItemId))
                .map(row => ({ branch: nullable(row.branch), workItemId: row.workItemId })) ?? [],
              sourceLimited: state.incomplete || Boolean(totals?.incomplete) };
          }
          if (section === 'changes') {
            const { offset, limit, snapshotHash } = input;
            const page = { offset, limit, snapshotHash };
            if (scope !== undefined) {
              const state = await git.scopeStatus(projectId, scope);
              assertTarget();
              return { sourceLimited: state.incomplete, ...listPage(state.files.map(file => ({ ...change(file), workItemId,
                branch: nullable(state.branch) })), page, scopePage) };
            }
            const result = await git.readWorkingChanges(projectId);
            assertTarget();
            const visible = ctx.visibleWorkItemIds();
            const rows = result.entries.filter(entry => entry.workItemId === null || visible.has(entry.workItemId))
              .flatMap(entry => entry.files.map(file => ({ ...change(file), workItemId: entry.workItemId, branch: nullable(entry.branch) })));
            return { sourceLimited: result.incomplete, ...listPage(rows, page, scopePage) };
          }
          if (section === 'graph') {
            const { offset = 0, limit = 50, branch, snapshotHash } = input;
            const options = { limit, skip: offset, ...(branch === undefined ? {} : { branch }) };
            const result = scope === undefined ? await git.graph(projectId, options) : await git.worktreeGraph(projectId, scope, options);
            assertTarget();
            const visible = ctx.visibleWorkItemIds();
            const heads = 'heads' in result ? result.heads.filter(row => row.workItemId === null || visible.has(row.workItemId)) : [];
            const refs = new Set(heads.map(head => head.name));
            const commits = result.commits.filter(row => row.workItemId === null || visible.has(row.workItemId));
            const cursor = applicationHash({ scopePage, branch, visible: [...visible].sort(),
              history: 'tips' in result ? { tips: result.tips, heads: heads.map(head => [head.name, head.sha]) } : { head: result.head, base: result.base } });
            if (snapshotHash && snapshotHash !== cursor) throw new DomainError('conflict', m.srv_application_snapshot_changed());
            const sourceLimited = Boolean(result.sourceLimited);
            const pageInfo = { offset, limit, nextOffset: result.hasMore && result.commits.length ? offset + result.commits.length : null,
              snapshotHash: cursor, sourceLimited, branch: nullable(result.branch) };
            if ('heads' in result) {
              const shas = new Set(commits.map(row => row.sha));
              const developments = Object.values(result.developments).filter(row => visible.has(row.workItemId)).map(development);
              return { ...pageInfo, commits: commits.map(row => commit(row, row.refs.filter(ref => refs.has(ref)))),
                heads: heads.filter(row => shas.has(row.sha)).map(row => ({ branch: safe(row.name), sha: row.sha, workItemId: row.workItemId })),
                defaultBranch: safe(result.defaultBranch), defaultTip: result.defaultTip, developments,
                attribution: commits.map(row => ({ sha: row.sha, ...attribution(result.attribution[row.sha]!) })) };
            }
            return { ...pageInfo, head: result.head, base: result.base, commits: commits.map(row => commit(row, [])) };
          }
          if (section === 'commit') {
            const result = await git.commitDetail(projectId, input.sha, scope);
            assertTarget();
            const visible = ctx.visibleWorkItemIds();
            if (result.commit.workItemId !== null && !visible.has(result.commit.workItemId)) throw missingCommit();
            const { offset, limit, snapshotHash } = input;
            // Branch names come from graph/owned status where task attribution can be checked.
            return { commit: commit(result.commit, []), attribution: attribution(result.attribution),
              files: listPage(result.files.map(change), { offset, limit, snapshotHash }, { ...scopePage, sha: result.commit.sha }),
              sourceLimited: Boolean(result.sourceLimited) };
          }
          if (isAbsolute(input.path) || win32.isAbsolute(input.path) || input.path.split(/[\\/]/).includes('..')) { // keyword-ok: filesystem path components.
            throw new DomainError('validation_error', m.srv_git_path_invalid());
          }
          const detail = input.sha === undefined ? null : await git.commitDetail(projectId, input.sha, scope);
          assertTarget();
          const commitOwner = detail?.commit.workItemId ?? null;
          const assertCommitOwner = () => {
            if (commitOwner !== null && !ctx.visibleWorkItemIds().has(commitOwner)) throw missingCommit();
          };
          assertCommitOwner();
          const diff = detail === null ? await git.changesFileDiff(projectId, scope ?? 'checkout', input.path, scope !== undefined)
            : await git.commitFileDiff(projectId, detail.commit.sha, input.path, scope);
          assertTarget();
          assertCommitOwner();
          const { offset, limit, contentHash } = input;
          return { ...textPage(safe(diff.patch), { offset, limit, contentHash }), sourceLimited: diff.truncated };
        } catch (error) {
          assertTarget();
          if (error instanceof DomainError && error.code !== 'git_error') throw error;
          throw new DomainError('git_error', m.srv_application_failed());
        }
      });
    },
  });
}
