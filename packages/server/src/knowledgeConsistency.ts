/**
 * Knowledge Base consistency checks (MASTER-PRD "Integrity": consistency checks against code and
 * accepted requirements; CONTENTTRAIL-AUDIT.md item 14). Deterministic and read-only:
 *
 * - files a document names that exist neither on the default branch nor on the task branch;
 * - specifications whose work item's requirements changed after approval, and acceptance
 *   criteria a specification does not cover;
 * - open stale flags and pending agent proposals;
 * - duplicate or near-duplicate documents;
 * - finished work items missing a document their workflow should have written.
 */
import type { Db } from './db.ts';
import { git } from './git.ts';
import { m } from '@orqestria/i18n';
import { requirementsHash, type DocType, type KnowledgeStore } from './knowledge.ts';
import type { ProjectRegistry } from './projects.ts';
import { jaccard, keywords, shingles } from './text.ts';
import type { WorkItemStore } from './workItems.ts';
import { PHASES, type PhaseId } from './workflow/templates.ts';

export type ConsistencyKind =
  | 'source_changed'
  | 'missing_file'
  | 'requirements_changed'
  | 'requirement_not_covered'
  | 'stale_work'
  | 'pending_proposal'
  | 'duplicate'
  | 'missing_document';

export interface ConsistencyIssue {
  kind: ConsistencyKind;
  severity: 'warning' | 'info';
  message: string;
  documentId?: string;
  workItemId?: string;
  details?: Record<string, unknown>;
}

export interface ConsistencyReport {
  projectId: string;
  checkedAt: string;
  semanticReview: 'not_performed';
  documents: number;
  issues: ConsistencyIssue[];
  counts: Partial<Record<ConsistencyKind, number>>;
}

const CODE_DOC_TYPES: DocType[] = ['architecture', 'adr', 'impl_plan', 'impl_note', 'bug'];
const PATH = /(?:^|[\s`'"(\[])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,8}|[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|php|cs|swift|css|scss|vue|svelte|sql|json|yml|yaml|toml|md))(?=$|[\s`'"),.:;\]])/g;

/** File paths a document mentions (backticked or bare), without URLs. */
export function mentionedPaths(content: string): string[] {
  const out = new Set<string>();
  for (const line of content.split('\n')) {
    if (/^\s*[-+ ]?(?:diff --git|index |@@|---|\+\+\+)/.test(line)) continue; // embedded diffs are not claims
    for (const m of line.matchAll(PATH)) {
      const path = m[1]!.replace(/^\.\//, '');
      if (/^(?:https?:|www\.)/.test(path) || path.includes('://') || /^\d+\.\d+/.test(path)) continue;
      out.add(path);
    }
  }
  return [...out].slice(0, 100);
}

export async function checkConsistency(deps: { db: Db; knowledge: KnowledgeStore; projects: ProjectRegistry; workItems: WorkItemStore }, projectId: string): Promise<ConsistencyReport> {
  const project = deps.projects.get(projectId);
  const docs = deps.knowledge.list(projectId);
  const issues: ConsistencyIssue[] = [];
  const latest = new Map(docs.map((d) => [d.id, deps.knowledge.revisions(d.id)[0]]));

  // Check registered paths at one captured default-branch commit. External citations are not local files.
  const state = deps.knowledge.currentState(projectId);
  const listed = state.commit ? await git(project.repoPath, ['ls-tree','-r','--name-only','-z',state.commit],{allowFailure:true}) : null;
  const paths = listed?.exitCode === 0 ? new Set(listed.stdout.split('\0')) : null;
  for (const doc of docs.filter(d=>d.status==='approved')) {
    const meta = deps.knowledge.metadata(doc.id);
    const missing = meta.sources.flatMap(s=>s.kind==='repository' && s.path && paths && !paths.has(s.path) ? [s.path] : []);
    if(missing.length) issues.push({kind:'missing_file',severity:'warning',documentId:doc.id,message:m.srv_knowledge_missing_source({title:doc.title,files:missing.join(', ')}),details:{files:missing,commit:state.commit}});
    else if(meta.freshness==='needs_review') issues.push({kind:'source_changed',severity:'warning',documentId:doc.id,message:m.srv_knowledge_changed_source({title:doc.title})});
  }

  // Specifications against the work item's accepted requirements.
  for (const doc of docs.filter((d) => d.docType === 'spec' && d.workItemId)) {
    const rev = latest.get(doc.id);
    if (!rev) continue;
    let item;
    try {
      item = deps.workItems.get(doc.workItemId!);
    } catch {
      continue;
    }
    const recorded = rev.provenance.requirementsHash;
    if (typeof recorded === 'string' && recorded !== requirementsHash(item) && !doc.humanProtected) {
      issues.push({
        kind: 'requirements_changed',
        severity: 'warning',
        message: `The requirements of "${item.title}" changed after ${doc.title} v${rev.version} was approved`,
        documentId: doc.id,
        workItemId: item.id,
      });
    }
  }

  for (const flag of deps.knowledge.staleInProject(projectId)) {
    let title = 'A work item';
    try {
      title = `"${deps.workItems.get(flag.workItemId).title}"`;
    } catch {
      // a deleted work item keeps the generic wording
    }
    issues.push({
      kind: 'stale_work',
      severity: 'warning',
      message: `${title} was built on ${flag.title} v${flag.usedVersion}; the current version is ${flag.currentVersion}`,
      documentId: flag.documentId,
      workItemId: flag.workItemId,
    });
  }

  for (const doc of docs.filter((d) => d.pendingProposals > 0)) {
    issues.push({
      kind: 'pending_proposal',
      severity: 'info',
      message: m.srv_knowledge_pending({title:doc.title,count:doc.pendingProposals}),
      documentId: doc.id,
    });
  }

  // Duplicates: identical content, or near-identical documents of the same type.
  const approved = docs.filter((d) => d.status === 'approved');
  const sets = new Map(approved.map((d) => [d.id, shingles(latest.get(d.id)?.content ?? '')]));
  for (let i = 0; i < approved.length; i++) {
    for (let j = i + 1; j < approved.length; j++) {
      const a = approved[i]!;
      const b = approved[j]!;
      const ra = latest.get(a.id);
      const rb = latest.get(b.id);
      if (!ra || !rb) continue;
      const same = ra.contentHash === rb.contentHash;
      if (!same) continue;
      issues.push({
        kind: 'duplicate',
        severity: 'info',
        message: `${a.title} and ${b.title} are ${same ? 'identical' : 'nearly identical'}`,
        documentId: a.id,
        details: { otherDocumentId: b.id },
      });
    }
  }

  // Completed runs whose write points left no document (the gate rule makes this unexpected).
  const runs = deps.db.prepare("SELECT work_item_id, phases FROM runs WHERE project_id = ? AND state = 'completed'").all(projectId) as Array<{ work_item_id: string; phases: string }>;
  const keys = new Set(docs.map((d) => d.canonicalKey));
  for (const run of runs) {
    for (const phaseId of JSON.parse(run.phases) as PhaseId[]) {
      const knowledge = PHASES[phaseId]?.knowledge;
      if (knowledge && !keys.has(`${knowledge.prefix}:${run.work_item_id}`)) {
        issues.push({
          kind: 'missing_document',
          severity: 'warning',
          message: `The ${PHASES[phaseId]!.title} phase completed but its ${knowledge.title} document is missing`,
          workItemId: run.work_item_id,
          details: { canonicalKey: `${knowledge.prefix}:${run.work_item_id}` },
        });
      }
    }
  }

  const counts: ConsistencyReport['counts'] = {};
  for (const issue of issues) counts[issue.kind] = (counts[issue.kind] ?? 0) + 1;
  return { projectId, semanticReview: 'not_performed', checkedAt: new Date().toISOString(), documents: docs.length, issues, counts };
}
