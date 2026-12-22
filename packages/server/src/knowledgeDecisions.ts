import { createHash } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';

export const DECISION_CLASSES = ['mechanical', 'taste', 'technical_direction', 'direction'] as const;
/**
 * What each decision class means, read by every speaker that writes an orqestria-decisions block (the Hub and the
 * Dynamic lead). Only a direction decision stops for the person, so it is drawn narrowly here, in model input.
 */
export const DECISION_CLASS_RULE = 'Decision classes: mechanical for a choice with one obvious answer; taste for look, wording or naming; technical_direction for how the work is built, checked or run: code, data model, migrations and how they are tracked, tests, tools, environment and deployment mechanics, even when production behaviour changes; direction only for a business decision of the owner: money, publishing, live data, privacy, legal, access to an account or system the owner controls, a change to the agreed scope, or whether an identity the owner already has is kept, renewed or dropped. Keeping to the agreed scope is not a direction decision: record it as technical_direction and propose the extra work instead. A blocked tool, a missing environment, or a check that needs a program or a person this machine and team do not have is not a decision either: do all that remains, run the closest check you can, and say what could not be checked as an open point.'; // i18n-ignore: model input
/**
 * The one check of a direction label before it stops a run for the person: the lead reads the class rule again and
 * writes its decision journal anew. Only the class is in question; a decision that stays direction keeps its questionId.
 */
export function directionConfirmPrompt(decisions: ReadonlyArray<{ questionId: string; choice: string }>): string {
  return [
    `Your orqestria-decisions block marks ${decisions.length} decision${decisions.length === 1 ? '' : 's'} as class direction, which stops this run until the owner answers:`, // i18n-ignore: model input
    ...decisions.map((decision) => `- ${decision.questionId}: ${decision.choice}`),
    DECISION_CLASS_RULE,
    'Check each one against this rule. Keep class direction only for a business decision the owner must make; a choice that keeps the agreed scope, leaves things as they were or works around a blocked tool is technical_direction. Change no files for this. Write the whole orqestria-decisions block again, every decision with its questionId, and end your reply with it.', // i18n-ignore: model input
  ].join('\n');
}
export const DECISION_BASES = ['goals', 'decided', 'principle', 'assumed', 'person'] as const;
export type DecisionLifecycle = 'proposed' | 'current' | 'superseded' | 'withdrawn';
export interface DecisionInput {
  projectId: string; documentId: string; documentVersion: number; questionId: string;
  class: (typeof DECISION_CLASSES)[number]; basis: (typeof DECISION_BASES)[number]; choice: string; why: string;
  personConfirmed: boolean; directionAuthorized?: boolean; actor: string; supersedes?: { decisionId: string; version: number };
}
export interface KnowledgeDecision {
  id: string; projectId: string; documentId: string; documentVersion: number; questionId: string;
  workItemId: string | null; class: DecisionInput['class']; basis: DecisionInput['basis']; choice: string; why: string;
  authority: 'person' | 'agent'; lifecycle: DecisionLifecycle; currentLifecycle: DecisionLifecycle;
  supersedes: string | null; version: number; createdAt: string; decidedBy: string;
}
interface Row { id: string; project_id: string; document_id: string; document_version: number; question_id: string;
  work_item_id: string | null; decision_class: DecisionInput['class']; basis: DecisionInput['basis']; choice: string; why: string;
  authority: KnowledgeDecision['authority']; lifecycle: DecisionLifecycle; supersedes: string | null; version: number; created_at: string }

/** Immutable choices, explicit scope/authority, versioned lifecycle. Logs remain untouched history. */
export class KnowledgeDecisions {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }
  record(input: DecisionInput): KnowledgeDecision {
    return transaction(this.db, () => {
      const doc = this.db.prepare('SELECT d.work_item_id FROM knowledge_documents d JOIN knowledge_revisions r ON r.document_id=d.id WHERE d.id=? AND d.project_id=? AND r.version=?').get(input.documentId, input.projectId, input.documentVersion) as { work_item_id: string | null } | undefined;
      if (!doc || !input.choice.trim() || !input.questionId || !DECISION_CLASSES.includes(input.class) || !DECISION_BASES.includes(input.basis)) throw this.invalid();
      const id = `kd-${createHash('sha256').update(JSON.stringify([input.documentId, input.documentVersion, input.questionId, input.choice])).digest('hex').slice(0, 32)}`;
      if (this.db.prepare('SELECT 1 FROM knowledge_decisions WHERE id=? AND project_id=?').get(id, input.projectId)) return this.get(input.projectId, id);
      const authority = input.personConfirmed ? 'person' : 'agent';
      const lifecycle: DecisionLifecycle = !input.personConfirmed && (input.basis === 'person' || (input.class === 'direction' && !input.directionAuthorized)) ? 'proposed' : 'current';
      if (input.supersedes) {
        const old = this.get(input.projectId, input.supersedes.decisionId);
        if (lifecycle !== 'current' || old.version !== input.supersedes.version || old.lifecycle !== 'current' || old.workItemId !== doc.work_item_id || (old.authority === 'person' && authority !== 'person')) throw this.invalid();
        this.transition(old, 'superseded', input.actor);
      }
      const stamp = now();
      this.db.prepare(`INSERT INTO knowledge_decisions(id,project_id,document_id,document_version,question_id,work_item_id,decision_class,basis,choice,why,authority,lifecycle,supersedes,version,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`).run(id, input.projectId, input.documentId, input.documentVersion, input.questionId, doc.work_item_id, input.class, input.basis, input.choice, input.why, authority, lifecycle, input.supersedes?.decisionId ?? null, stamp);
      this.db.prepare('INSERT INTO knowledge_decision_states(decision_id,version,lifecycle,actor,created_at) VALUES(?,1,?,?,?)').run(id, lifecycle, input.actor, stamp);
      return this.get(input.projectId, id);
    });
  }
  get(projectId: string, id: string, version?: number): KnowledgeDecision {
    const row = this.db.prepare('SELECT * FROM knowledge_decisions WHERE id=? AND project_id=?').get(id, projectId) as Row | undefined;
    if (!row) throw this.invalid();
    const historical = version === undefined ? null : this.db.prepare('SELECT lifecycle FROM knowledge_decision_states WHERE decision_id=? AND version=?').get(id, version) as { lifecycle: DecisionLifecycle } | undefined;
    if (version !== undefined && !historical) throw this.invalid();
    return { id: row.id, projectId: row.project_id, documentId: row.document_id, documentVersion: row.document_version, questionId: row.question_id, workItemId: row.work_item_id,
      class: row.decision_class, basis: row.basis, choice: row.choice, why: row.why, authority: row.authority, lifecycle: historical?.lifecycle ?? row.lifecycle, currentLifecycle: row.lifecycle,
      decidedBy: (this.db.prepare('SELECT actor FROM knowledge_decision_states WHERE decision_id=? AND version=1').get(id) as {actor:string}).actor,
      supersedes: row.supersedes, version: version ?? row.version, createdAt: row.created_at };
  }
  list(projectId: string, options: { activeOnly?: boolean; workItemId?: string | null } = {}): KnowledgeDecision[] {
    const rows = this.db.prepare(`SELECT id FROM knowledge_decisions WHERE project_id=? ${options.activeOnly ? "AND lifecycle='current'" : ''}
      ${options.workItemId !== undefined ? 'AND work_item_id IS ?' : ''} ORDER BY rowid DESC`).all(projectId, ...(options.workItemId !== undefined ? [options.workItemId] : [])) as Array<{ id: string }>;
    return rows.map(row => this.get(projectId, row.id));
  }
  withdraw(projectId: string, id: string, expectedVersion: number, actor: string, personConfirmed: boolean): void {
    transaction(this.db, () => {
      const old = this.get(projectId, id);
      if (old.version !== expectedVersion || !['current', 'proposed'].includes(old.lifecycle) || (old.authority === 'person' && !personConfirmed)) throw this.invalid();
      this.transition(old, 'withdrawn', actor);
    });
  }
  private transition(old: KnowledgeDecision, lifecycle: DecisionLifecycle, actor: string): void {
    this.db.prepare('UPDATE knowledge_decisions SET lifecycle=?,version=version+1 WHERE id=? AND version=?').run(lifecycle, old.id, old.version);
    this.db.prepare('INSERT INTO knowledge_decision_states(decision_id,version,lifecycle,actor,created_at) VALUES(?,?,?,?,?)').run(old.id, old.version + 1, lifecycle, actor, now());
  }
  private invalid(): DomainError { return new DomainError('conflict', m.srv_knowledge_decision_invalid()); }
}
