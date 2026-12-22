import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { openDatabase, type Db } from '../src/db.ts';
import { EventStore } from '../src/events.ts';
import { KnowledgeStore } from '../src/knowledge.ts';
import { runRecord } from '../src/learning/runRecord.ts';
import { migrations } from '../src/migrations.ts';
import { recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import { scratchDir } from './helpers.ts';

const open: Db[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });
const PRIVATE = 'PRIVATE fixture question, name and instruction';
function setup(path = ':memory:', legacy = false) {
  const db = openDatabase(path, legacy ? { migrations: migrations.filter(migration => migration.id < '0062_dynamic_workflow') } : {});
  open.push(db);
  db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at) VALUES('project','Metrics project','/metrics-repo','main','2026-01-01','2026-01-01')").run();
  const events = new EventStore(db), knowledge = new KnowledgeStore(db, events);
  return { db, events, knowledge };
}
function item(db: Db, id: string, state = 'running', revision = 1) {
  db.prepare("INSERT INTO work_items(id,project_id,type,title,priority,state,template,dynamic_contract,created_at,updated_at) VALUES(?,'project','task',?,'medium',?,'dynamic',?,'2026-01-01','2026-01-01')")
    .run(id, PRIVATE, state, JSON.stringify({ revision, settings: { ownRules: PRIVATE } }));
}
function run(db: Db, id: string, workItemId: string, state = 'active', revision = 1) {
  db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,dynamic_contract,created_at,updated_at) VALUES(?,'project',?,'dynamic','[\"dynamic\"]',?,?,'2026-01-01','2026-01-01')")
    .run(id, workItemId, state, JSON.stringify({ revision }));
}
function attempt(db: Db, id: string, runId: string, selection: unknown, index = 1) {
  db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,selection,created_at,updated_at) VALUES(?,?,'dynamic',?,'complete',?,'2026-01-01','2026-01-01')")
    .run(id, runId, index, JSON.stringify(selection));
}
const consult = (id: string, questionId: string, questionFingerprint: string, round: number, role = 'opinion', outcome = 'answered') => ({ id, questionId, questionFingerprint, round, role, outcome, durationMs: 10, question: PRIVATE, agent: PRIVATE, answer: PRIVATE });
const cap = (questionId: string, questionFingerprint: string, at = '2026-01-02T00:00:00.000Z') => ({ questionId, questionFingerprint, at });
function decision(knowledge: KnowledgeStore, questionId: string, assumed = false, personConfirmed = false) {
  recordReviewDecision(knowledge, { projectId: 'project', workItem: { id: 'item-a', title: PRIVATE }, phase: 'dynamic', questionIds: [questionId], questions: [PRIVATE], decision: PRIVATE, why: PRIVATE, decidedBy: PRIVATE, assumed, personConfirmed });
}
const stringValues = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(stringValues) : [];

describe('privacy-safe Dynamic measurements', () => {
  it('distributes consultations per item and rounds per question across attempts and retries without splitting renamed questions', () => {
    const { db } = setup();
    item(db, 'item-a'); item(db, 'item-b'); item(db, 'item-c');
    run(db, 'run-a1', 'item-a', 'failed'); run(db, 'run-a2', 'item-a'); run(db, 'run-b', 'item-b'); run(db, 'run-c', 'item-c');
    attempt(db, 'a1', 'run-a1', { dynamicConsults: [consult('c1', 'private-id-one', 'private-digest-one', 1), consult('c2', 'private-id-two', 'private-digest-two', 1, 'draft', 'failed')] });
    attempt(db, 'a2', 'run-a2', { dynamicConsults: [consult('c3', 'renamed-private-id', 'private-digest-one', 2)], dynamicFinalReview: { status: 'approved' } });
    attempt(db, 'b', 'run-b', { dynamicConsults: [consult('c4', 'private-id-one', 'private-digest-one', 1, 'spec')], dynamicFinalReview: { status: 'changes_requested' } });
    const metrics = runRecord(db, 'project').dynamic;
    expect(metrics).toMatchObject({ consultations: 4, failedConsultations: 1, consultationMs: 40, consultedItems: 2, consultsPerItem: [{ consults: 0, items: 1 }, { consults: 1, items: 1 }, { consults: 3, items: 1 }], roundsPerQuestion: [{ rounds: 1, questions: 2 }, { rounds: 2, questions: 1 }], approvedChecks: 1, rejectedChecks: 1, byRole: { opinion: 2, draft: 1, spec: 1, unblock: 0 } });
    expect(stringValues(metrics)).toEqual([]);
    for (const secret of [PRIVATE, 'item-a', 'run-a1', 'private-id', 'private-digest']) expect(JSON.stringify(metrics)).not.toContain(secret);
  });

  it('counts actual post-cap decisions from provenance, distinguishes assumptions, and excludes old or unrelated decisions', () => {
    const { db, knowledge } = setup(); item(db, 'item-a'); run(db, 'run-a', 'item-a');
    decision(knowledge, 'before-cap');
    db.prepare("UPDATE knowledge_revisions SET created_at='2026-01-01T00:00:00.000Z'").run();
    attempt(db, 'a', 'run-a', { dynamicConsults: [consult('c1', 'canonical-choice', 'same-question', 1)], dynamicCapQuestions: [cap('renamed-choice', 'same-question'), cap('never-decided', 'another-question'), cap('before-cap', 'older-decision'), cap('owner-choice', 'owner-question')] });
    expect(runRecord(db, 'project').dynamic).toMatchObject({ capQuestions: 4, decidedAfterCap: 0, assumedAfterCap: 0 });
    decision(knowledge, 'canonical-choice', true);
    decision(knowledge, 'unrelated-choice');
    decision(knowledge, 'owner-choice', false, true);
    attempt(db, 'a2', 'run-a', { dynamicCapQuestions: [cap('renamed-choice', 'same-question')] }, 2);
    const metrics = runRecord(db, 'project').dynamic;
    expect(metrics).toMatchObject({ capQuestions: 4, decidedAfterCap: 1, assumedAfterCap: 1, unknownBasisAfterCap: 0 });
    expect(stringValues(metrics)).toEqual([]);
  });

  it('reports recorded reserve and proposal outcomes, recovery ownership/current results and effective config revisions', () => {
    const { db, events } = setup();
    item(db, 'item-a', 'blocked', 1); item(db, 'item-b', 'done', 2); item(db, 'item-c', 'running', 2);
    run(db, 'run-a', 'item-a', 'blocked', 1); run(db, 'run-b', 'item-b', 'completed', 2); run(db, 'run-c', 'item-c', 'active', 2);
    db.prepare("UPDATE work_items SET dynamic_state=? WHERE id='item-a'").run(JSON.stringify({ reserve: true, businessExecutionCount: 1 }));
    const emit = (type: string, payload: Record<string, unknown>) => events.append({ projectId: 'project', actor: PRIVATE, type, payload });
    const proposal = { workItemId: 'item-a', rootItemId: 'item-a', fingerprint: 'private-proposal', result: 'roadmap', proposalIds: ['private-proposal-1', 'private-proposal-2'] };
    emit('dynamic.proposal_resolved', proposal); emit('dynamic.proposal_resolved', proposal);
    emit('dynamic.proposal_resolved', { ...proposal, fingerprint: 'private-reserve', result: 'reserve', reserveItemId: 'item-a', proposalIds: [] });
    emit('chat.recovery_strategy', { workItemId: 'item-a', runId: 'run-a', fingerprint: 'first', decisionOwner: 'project_lead', instruction: PRIVATE });
    emit('chat.recovery_strategy', { workItemId: 'item-a', runId: 'run-a', fingerprint: 'second', decisionOwner: 'project_lead', instruction: PRIVATE });
    emit('chat.recovery_strategy', { workItemId: 'item-b', runId: 'run-b', decisionOwner: 'cortex', instruction: PRIVATE });
    emit('chat.recovery_strategy', { workItemId: 'item-c', runId: 'run-c', decisionOwner: 'person', instruction: PRIVATE });
    emit('chat.recovery_strategy', { workItemId: 'item-c', instruction: PRIVATE });
    emit('project.dynamic_workflow_changed', { previousRevision: 0, revision: 1, before: {}, after: { ownRules: PRIVATE }, reason: PRIVATE });
    emit('project.dynamic_workflow_changed', { previousRevision: 1, revision: 2, before: {}, after: { ownRules: PRIVATE }, reason: PRIVATE });
    db.prepare("UPDATE projects SET settings=? WHERE id='project'").run(JSON.stringify({ dynamicWorkflow: { revision: 2, settings: { ownRules: PRIVATE } } }));
    const metrics = runRecord(db, 'project').dynamic;
    expect(metrics).toMatchObject({ reserveItems: 1, roadmapProposals: 2, businessChecks: 1, recovery: { decisions: 5, byOwner: { project_lead: 2, cortex: 1, person: 1, unknown: 1 }, results: { superseded: 1, blocked: 1, completed: 1, active: 1, unknown: 1 } }, configuration: { changes: 2, revisions: [1, 2], effectiveRevision: 2, contractRevisions: [{ revision: 1, runs: 1 }, { revision: 2, runs: 2 }] } });
    expect(stringValues(metrics)).toEqual([]);
    expect(JSON.stringify(metrics)).not.toContain('private');
  });

  it('does not infer an assumption basis when older provenance omitted it', () => {
    const { db, knowledge } = setup(); item(db, 'item-a'); run(db, 'run-a', 'item-a');
    attempt(db, 'a', 'run-a', { dynamicCapQuestions: [cap('old-choice', 'old-question')] });
    decision(knowledge, 'old-choice');
    db.prepare("UPDATE knowledge_revisions SET provenance=json_remove(provenance,'$.assumed')").run();
    expect(runRecord(db, 'project').dynamic).toMatchObject({ decidedAfterCap: 1, assumedAfterCap: 0, unknownBasisAfterCap: 1 });
  });

  it('reads pre-Dynamic databases without a migration or fabricated activity', () => {
    const { db } = setup(':memory:', true);
    const before = db.prepare('SELECT COUNT(*) n FROM schema_migrations').get();
    expect(runRecord(db, 'project').dynamic).toMatchObject({ runs: 0, consultations: 0, consultsPerItem: [], roundsPerQuestion: [], capQuestions: 0, decidedAfterCap: 0, roadmapProposals: 0, recovery: { decisions: 0 }, configuration: { changes: 0, revisions: [], effectiveRevision: 0, contractRevisions: [] } });
    expect(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()).toEqual(before);
  });

  it('prints Dynamic measurements in the ordinary metrics CLI without adding private Dynamic text', () => {
    const path = join(scratchDir(), 'dynamic-metrics.db');
    const { db, events } = setup(path); item(db, 'private-item-id'); run(db, 'private-run-id', 'private-item-id');
    attempt(db, 'private-attempt-id', 'private-run-id', { dynamicConsults: [consult('private-consult-id', 'private-question-id', 'private-fingerprint', 1)] });
    events.append({ projectId: 'project', actor: PRIVATE, type: 'project.dynamic_workflow_changed', payload: { revision: 1, reason: PRIVATE, after: { ownRules: PRIVATE } } });
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../../scripts/runMetrics.ts'), path, 'project'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('| Dynamic consultations | 1');
    expect(result.stdout).toContain('| Dynamic consultations per item |');
    expect(result.stdout).toContain('| Dynamic rounds per question |');
    expect(result.stdout).toContain('| Dynamic decisions after the cap |');
    expect(result.stdout).toContain('| Dynamic recovery decisions |');
    expect(result.stdout).toContain('| Dynamic configuration revisions |');
    expect(result.stdout).not.toContain(PRIVATE);
    expect(result.stdout).not.toContain('private-question-id');
    expect(result.stdout).not.toContain('private-fingerprint');
    // This file remains available after close for diagnosis; the CLI opens it read-only.
  });
});
