/**
 * A review's three channels: a fix goes back to the lead, a decision blocks for the Agent Hub's
 * stuck-task decision, an insight becomes a hub proposal; a decided point is written to the
 * Knowledge Base and later reviewers of the work item see it.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { agentsCanWorkOn, restartable } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import { buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { decidedPointsBlock, decidedQuestionIds, decidedQuestions, decisionRecordKey, projectDecidedAnswer, recordHubDecisions, recordReviewDecision } from '../src/workflow/reviewDecisions.ts';
import { aggregate, diffFiles, parseReview, type Finding, type StoredReview } from '../src/workflow/reviews.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const major = { severity: 'major' as const, location: 'README.md', evidence: 'The approval is pending', fix: 'Record it' };
const stored = (findings: object[], verdict: StoredReview['verdict'] = 'changes_requested'): StoredReview => ({
  reviewerAgentId: 'r1', provider: 'codex', verdict, summary: 's', findings: parseReview(JSON.stringify({ verdict, findings }))!.findings, artifactHash: 'h',
});

describe('the kind of a finding', () => {
  it('is fix when the reviewer gives none', () => {
    expect(parseReview(JSON.stringify({ verdict: 'changes_requested', findings: [major] }))!.findings[0]!.kind).toBe('fix');
  });

  it('reads decision and insight', () => {
    const review = parseReview(JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, kind: 'decision' }, { ...major, kind: 'insight' }] }))!;
    expect(review.findings.map((f) => f.kind)).toEqual(['decision', 'insight']);
  });

  it('routes a blocking decision apart from the fixes, and never blocks on an insight', () => {
    const outcome = aggregate([stored([{ ...major, kind: 'decision' }, { ...major, kind: 'insight', evidence: 'A wider rule' }, { ...major, severity: 'minor', evidence: 'typo' }])], 1);
    expect(outcome.blocking).toBe(true);
    expect(outcome.decisions).toHaveLength(1);
    expect(outcome.findings).toEqual([]);
    expect(outcome.insights.map((f) => f.evidence)).toEqual(['A wider rule']);
    expect(outcome.smaller.map((f) => f.evidence)).toEqual(['typo']);

    const insightOnly = aggregate([stored([{ ...major, kind: 'insight' }], 'approved')], 1);
    expect(insightOnly.blocking).toBe(false);
    expect(insightOnly.insights).toHaveLength(1);
  });

  it('in a revision round a new blocking finding outside the changed files is a note', () => {
    const scope = { previous: [major], changedFiles: ['src/auth.ts'] };
    const outside = aggregate([stored([{ ...major, location: 'src/billing.ts:10', evidence: 'A new bug' }])], 1, undefined, 'balanced', scope);
    expect(outside.blocking).toBe(false);
    expect(outside.smaller[0]).toMatchObject({ location: 'src/billing.ts:10', outsideChange: true });
    expect(aggregate([stored([{ ...major, location: 'src/auth.ts:10', evidence: 'A new bug' }])], 1, undefined, 'balanced', scope).blocking).toBe(true);
    expect(aggregate([stored([{ ...major, location: 'src/billing.ts:10', repeats: 'F1' }])], 1, undefined, 'balanced', scope).blocking).toBe(true);
    expect(aggregate([stored([{ ...major, location: 'src/billing.ts:10' }])], 1).blocking).toBe(true);
  });

  it('a finding the default branch has too goes to the default branch\'s repair, not back to this work', () => {
    const env = { ...major, cause: 'environment', location: 'packages/providers/test/isolation.test.ts', evidence: 'The isolation tests fail here and on the base commit alike', onDefaultBranch: true };
    const outcome = aggregate([stored([env])], 1);
    expect(outcome.blocking).toBe(false);
    expect(outcome.inherited).toEqual([expect.objectContaining({ location: env.location, inherited: true })]);
    expect(outcome.findings).toEqual([]);
    // Even a rejection resting only on such findings is no block.
    expect(aggregate([stored([env], 'rejected')], 1).blocking).toBe(false);
    // The task's own acceptance criterion stays the task's, wherever else it fails.
    expect(aggregate([stored([{ ...env, criterion: 2 }])], 1).blocking).toBe(true);
    // The repair task itself is never excused.
    const own = aggregate([stored([env])], 1, undefined, 'balanced', { ownsBase: true });
    expect(own.blocking).toBe(true);
    expect(own.inherited).toEqual([]);
  });

  it('reads the changed files of a unified diff', () => {
    expect(diffFiles('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/README.md b/README.md\n')).toEqual(['src/a.ts', 'README.md']);
  });

  it('settles a decided question only when it is the same question', () => {
    const decided = ['README.md: Who must approve the audit: Yara or the person?'];
    const other = aggregate([stored([{ ...major, kind: 'decision', evidence: 'Who must approve the deployment: Yara or the person?' }])], 1, undefined, 'balanced', { decided });
    expect(other.blocking).toBe(true);
    expect(other.decisions).toHaveLength(1);
    const same = aggregate([stored([{ ...major, kind: 'decision', evidence: 'who must  approve the audit: Yara or the person?' }])], 1, undefined, 'balanced', { decided });
    expect(same.blocking).toBe(false);
    expect(same.decisions).toEqual([]);
  });

  it('does not block on a decision already decided', () => {
    const outcome = aggregate([stored([{ ...major, kind: 'decision', evidence: 'Who must approve the audit: Yara or the person?' }])], 1, undefined, 'balanced',
      { decided: ['README.md: Who must approve the audit: Yara or the person?'] });
    expect(outcome.blocking).toBe(false);
    expect(outcome.decisions).toEqual([]);
    expect(outcome.smaller.map((f) => f.evidence)).toEqual(['Who must approve the audit: Yara or the person?']);
  });

  it('settles a decision finding by its question id before its wording', () => {
    const scope = { decided: ['README.md: Who must approve the audit: Yara or the person?'], decidedIds: ['audit-signoff'] };
    const byId = aggregate([stored([{ ...major, kind: 'decision', questionId: 'audit-signoff', evidence: 'Who signs the dependency audit now that Yara is away?' }])], 1, undefined, 'balanced', scope);
    expect(byId.blocking).toBe(false);
    expect(byId.decisions).toEqual([]);
    const newId = aggregate([stored([{ ...major, kind: 'decision', questionId: 'deployment-signoff', evidence: 'Who must approve the deployment?' }])], 1, undefined, 'balanced', scope);
    expect(newId.blocking).toBe(true);
    expect(newId.decisions).toHaveLength(1);
  });

  it('tells reviewers when each kind fits', () => {
    const agent = { id: 'a', name: 'Yara', role: 'Reviewer', persona: {}, provider: 'codex' } as unknown as Agent;
    const item = { id: 'w1', projectId: 'p1', type: 'task', title: 'T', description: 'D', acceptance: [], runPolicy: {} } as unknown as WorkItem;
    const prompt = buildReviewerPrompt({ agent, item, phase: resolveStep('implementation'), artifact: { kind: 'change', content: 'diff', hash: 'abcdef0123456789' } });
    expect(prompt).toContain('"kind":"fix|decision|insight"');
    expect(prompt).toContain('decision: ');
    expect(prompt).toContain('insight: ');
  });

  it('asks the reviewer what causes a finding and keeps the answer', () => {
    const agent = { id: 'a', name: 'Yara', role: 'Reviewer', persona: {}, provider: 'codex' } as unknown as Agent;
    const item = { id: 'w1', projectId: 'p1', type: 'task', title: 'T', description: 'D', acceptance: [], runPolicy: {} } as unknown as WorkItem;
    const prompt = buildReviewerPrompt({ agent, item, phase: resolveStep('implementation'), artifact: { kind: 'change', content: 'diff', hash: 'abcdef0123456789' } });
    expect(prompt).toContain('"cause":"code|environment|access|uncertain|spec"');
    const review = parseReview(JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'code', location: 'src/orders.ts:42', evidence: 'GET /orders/42 returns 404 Not Found because the route is never registered' }] }));
    expect(review?.findings[0]?.cause).toBe('code');
    expect(parseReview(JSON.stringify({ verdict: 'approved', findings: [{ severity: 'minor', location: 'a', evidence: 'b' }] }))?.findings[0]?.cause).toBeUndefined();
    // A cause it does not know costs the review nothing: the finding just names none.
    expect(parseReview(JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', cause: 'unknown', location: 'a', evidence: 'b' }] }))?.findings[0]).toMatchObject({ severity: 'major', cause: undefined });
  });

  it('tells a reviewer its mode', () => {
    const agent = { id: 'a', name: 'Yara', role: 'Reviewer', persona: {}, provider: 'codex' } as unknown as Agent;
    const item = { id: 'w1', projectId: 'p1', type: 'task', title: 'T', description: 'D', acceptance: [], runPolicy: {} } as unknown as WorkItem;
    const base = { agent, item, phase: resolveStep('implementation'), artifact: { kind: 'change', content: 'diff', hash: 'abcdef0123456789' } };
    expect(buildReviewerPrompt({ ...base, mode: 'challenge' })).toContain('Your mode: challenge.');
    expect(buildReviewerPrompt({ ...base, mode: 'ideate' })).toContain('Every finding you report is an insight');
    expect(buildReviewerPrompt(base)).toContain('Your mode: verify.');
  });
});

describe('a decision block in the Hub', () => {
  it('goes to the stuck-task decision without an automatic restart', () => {
    const detail = { code: 'review_decision' as const, phase: 'design', questions: ['Who signs off?'] };
    expect(agentsCanWorkOn(detail)).toBe(true);
    expect(restartable(detail)).toBe(false);
  });
});

describe('the decision record', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.close();
    if (dir) cleanup(dir);
    dir = undefined;
  });

  it('is written to the Knowledge Base under a stable key and shown to later reviewers', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Adopt the starter kit', description: 'Adopt it.' }, 'person');
    const first = { projectId: project.id, workItem: { id: item.id, title: item.title }, phase: 'design', questions: ['Must Yara sign off the audit?'], decision: 'Yara\'s review verdict is the sign-off', why: 'She reviews this item', decidedBy: 'person' };
    recordReviewDecision(rt.knowledge, first);
    recordReviewDecision(rt.knowledge, { ...first, questions: ['Keep the old config?'], decision: 'Drop it', why: '' });
    const docs = rt.knowledge.list(project.id, { workItemId: item.id }).filter((d) => d.canonicalKey === decisionRecordKey(item.id));
    expect(docs).toHaveLength(1);
    const content = rt.knowledge.latestContent(docs[0]!.id)!.content;
    expect(content).toContain('Must Yara sign off the audit?');
    expect(content).toContain('Drop it');
    const block = decidedPointsBlock(rt.knowledge, project.id, item.id);
    expect(block).toContain('Yara\'s review verdict is the sign-off');
    expect(block).toContain('Preserve authority and assumptions');
    expect(decidedPointsBlock(rt.knowledge, project.id, 'other')).toBe('');
    // Questions without supplied IDs receive stable IDs in this work item's scope.
    expect(decidedQuestionIds(rt.knowledge, project.id, item.id)).toHaveLength(2);
  });

  it('says when a decision was assumed for lack of information', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Adopt the starter kit', description: 'Adopt it.' }, 'person');
    const decision = { projectId: project.id, workItem: { id: item.id, title: item.title }, phase: 'design', questions: ['Keep the old config?'], decision: 'Drop it', why: 'The brief says speed matters', decidedBy: 'Cortex' };
    recordReviewDecision(rt.knowledge, { ...decision, assumed: true });
    const doc = rt.knowledge.list(project.id, { workItemId: item.id }).find((d) => d.canonicalKey === decisionRecordKey(item.id))!;
    const content = rt.knowledge.latestContent(doc.id)!.content;
    expect(content).toContain('- Why: The brief says speed matters\n- Basis: assumed for lack of information; confirm or change it\n- Decided by: Cortex');
    recordReviewDecision(rt.knowledge, { ...decision, questions: ['Keep the cache?'], decision: 'Keep it' });
    expect(rt.knowledge.latestContent(doc.id)!.content.match(/- Basis:/g)).toHaveLength(1);
  });
});

describe('reviews in a run', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); }
    if (dir) cleanup(dir);
    dir = undefined;
  });

  async function setup(script: ScriptFn) {
    dir = scratchDir();
    const backend = new ScriptedBackend({ script });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const repo = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.agents.create({ name: 'Lead', role: 'Software architect', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex' }, 'test');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'design', reviewerCount: 1, revisionRounds: 5 }] }, small.version, 'test');
    const work = rt.workItems.create({ projectId: repo.id, type: 'subtask', title: 'Validate input', description: 'Design input validation', runPolicy: { restarts: 2 } }, 'person');
    return { rt, backend, item: work, projectId: repo.id };
  }

  async function settle(rt: Runtime) {
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setImmediate(resolve));
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setImmediate(resolve));
  }

  it('blocks on a decision at once, with its question, without another round or restart', async () => {
    const { rt, backend, item } = await setup((req) => {
      if (req.role === 'lead') return { answer: 'Input design' };
      return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, kind: 'decision', evidence: 'Who must approve the audit: Yara or the person?' }, { ...major, location: 'b.md', evidence: 'A real bug' }] }) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'review_decision', phase: 'design', questions: ['README.md: Who must approve the audit: Yara or the person?'] });
    expect(backend.calls).toHaveLength(2);
    expect(run.budget.restartsUsed ?? 0).toBe(0);
  });

  it('records a decision resumed from the board with a note, so it is not asked again', async () => {
    const { rt, item, projectId } = await setup((req) => {
      if (req.role === 'lead') return { answer: 'Input design' };
      return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, kind: 'decision', evidence: 'Who must approve the audit: Yara or the person?' }] }) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'review_decision' });
    rt.orchestrator.resume(item.id, 'person', 'The person approves the audit');
    const block = decidedPointsBlock(rt.knowledge, projectId, item.id);
    expect(block).toContain('Who must approve the audit: Yara or the person?');
    expect(block).toContain('"choice":"The person approves the audit"');
    expect(block).toContain('"decidedBy":"person"');
  });

  it('does not block again on a question the record says is decided', async () => {
    const { rt, item, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' }
      : { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, kind: 'decision', evidence: 'Who must approve the audit: Yara or the person?' }] }) }));
    recordReviewDecision(rt.knowledge, { projectId, workItem: { id: item.id, title: item.title }, phase: 'design', questions: ['README.md: Who must approve the audit: Yara or the person?'], decision: 'The person approves', why: '', decidedBy: 'person' });
    expect(decidedQuestions(rt.knowledge, projectId, item.id)).toEqual(['README.md: Who must approve the audit: Yara or the person?']);
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
  });

  it('answers a question only after its predecessor is explicitly superseded', async () => {
    const { rt, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' } : { answer: JSON.stringify({ verdict: 'approved', findings: [] }) }));
    const decide = (choice: string, conversationId: string) => recordHubDecisions(rt.knowledge, { projectId, conversationId, title: 'Caching', decidedBy: 'Orion', decisions: [{ questionId: 'cache-ttl', class: 'taste', choice, why: '', basis: 'goals', reversible: true, ...(knowledgeDecision ? {supersedes:{decisionId:knowledgeDecision.id,version:knowledgeDecision.version}} : {}) }] });
    let knowledgeDecision: {id:string;version:number} | undefined;
    decide('FIRST: 60 s', 'c1');
    knowledgeDecision = rt.knowledge.decisions.list(projectId)[0];
    decide('SECOND: 120 s', 'c1');
    expect(projectDecidedAnswer(rt.knowledge, projectId, 'cache-ttl')).toBe('SECOND: 120 s');
    expect(projectDecidedAnswer(rt.knowledge, projectId, 'nobody-decided')).toBeNull();
  });

  it('files a hub decision record in the decisions slot, not among the project-wide documents', async () => {
    const { rt, item, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' } : { answer: JSON.stringify({ verdict: 'approved', findings: [] }) }));
    recordHubDecisions(rt.knowledge, { projectId, conversationId: 'c1', title: 'Caching', decidedBy: 'Orion', decisions: [{ questionId: 'cache-ttl', class: 'taste', choice: 'Cache for 60 s', why: '', basis: 'goals', reversible: true }] });
    expect(rt.knowledge.contextFor(projectId, item).find(e=>e.ref.canonicalKey==='decision:hub:c1')).toBeUndefined();
    const decision=rt.knowledge.decisions.list(projectId)[0]!;
    const entry = rt.knowledge.contextFor(projectId, item, {selectedDecisions:[{decisionId:decision.id,version:decision.version}]}).find((e) => e.ref.canonicalKey === 'decision:hub:c1')!;
    expect(entry).toBeTruthy();
    expect(entry.ref.reason).toBe('scoped decision');
  });

  it('keeps another work item’s decisions out of the lead and reviewer’s default context', async () => {
    const { rt, backend, item, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' } : { answer: JSON.stringify({ verdict: 'approved', findings: [] }) }));
    const other = rt.workItems.create({ projectId, type: 'task', title: 'Adopt the starter kit', description: 'Adopt it.' }, 'person');
    recordReviewDecision(rt.knowledge, { projectId, workItem: { id: other.id, title: other.title }, phase: 'implementation', questions: ['Keep the old config?'], decision: 'Drop it', why: 'Nobody reads it', decidedBy: 'person' });
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    for (const role of ['lead', 'reviewer'] as const) {
      const prompt = backend.calls.find((c) => c.role === role)!.prompt;
      expect(prompt).not.toContain('"choice":"Drop it"');
      expect(rt.knowledge.decisions.list(projectId,{workItemId:other.id})[0]!.choice).toBe('Drop it');
    }
  });

  it('never blocks on an ideate seat: its findings become insights', async () => {
    const { rt, item, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' }
      : { answer: JSON.stringify({ verdict: 'rejected', summary: 'Rethink it', findings: [{ ...major, location: 'errors.ts', evidence: 'Logs may hold personal data.', fix: 'Scrub personal data from logs.' }] }) }));
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'design', reviewerCount: 1, reviewerModes: ['ideate'], revisionRounds: 5 }] }, small.version, 'test');
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(rt.roadmap.proposals(projectId).map((p) => p.title)).toEqual(['Scrub personal data from logs.']);
    const review = rt.db.prepare('SELECT verdict, findings FROM reviews').get() as { verdict: string; findings: string };
    expect(review.verdict).toBe('approved');
    expect((JSON.parse(review.findings) as Finding[]).map((f) => f.kind)).toEqual(['insight']);
  });

  it('never blocks on an ideate seat whose answer is not a review', async () => {
    const { rt, backend, item, projectId } = await setup((req) => (req.role === 'lead' ? { answer: 'Input design' } : { answer: 'not json' }));
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'design', reviewerCount: 1, reviewerModes: ['ideate'], revisionRounds: 5 }] }, small.version, 'test');
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer')).toHaveLength(1);
    expect(rt.roadmap.proposals(projectId)).toEqual([]);
    expect(rt.db.prepare('SELECT verdict, summary FROM reviews').get()).toEqual({ verdict: 'approved', summary: 'The review was not valid JSON in the required format.' });
  });

  /**
   * A code step with two revision rounds: the lead writes alpha.ts and beta.ts first and rewrites
   * only alpha.ts afterwards; the reviewer asks for a change on alpha.ts in round 1, reports
   * `second` in round 2 and approves in round 3.
   */
  async function fixRound(second: object) {
    let leadCalls = 0;
    let reviewerCalls = 0;
    const env = await setup((req) => {
      if (req.role === 'lead') {
        leadCalls += 1;
        if (leadCalls === 1) writeFileSync(join(req.cwd, 'beta.ts'), 'export const beta = 1;\n');
        writeFileSync(join(req.cwd, 'alpha.ts'), `export const alpha = ${leadCalls};\n`);
        return { answer: 'LEAD-SELF-SUMMARY: changed files' };
      }
      reviewerCalls += 1;
      if (reviewerCalls === 1) return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', location: 'alpha.ts:1', evidence: 'The constant is wrong', fix: 'Fix the value' }] }) };
      if (reviewerCalls === 2) return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [second] }) };
      return { answer: JSON.stringify({ verdict: 'approved', findings: [] }) };
    });
    const small = env.rt.workflows.get('small');
    env.rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', reviewerCount: 1, revisionRounds: 2 }] }, small.version, 'test');
    await env.rt.orchestrator.start(env.item.id, 'person');
    await settle(env.rt);
    return env;
  }

  it('after a fix round a new major finding in an unchanged file does not block', async () => {
    const { rt, backend, item } = await fixRound({ severity: 'major', location: 'beta.ts:1', evidence: 'A new bug in beta', fix: 'Guard beta' });
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer')).toHaveLength(2);
  });

  it('after a fix round a new major finding in a changed file blocks', async () => {
    const { rt, backend, item } = await fixRound({ severity: 'major', location: 'alpha.ts:1', evidence: 'The fix broke the import', fix: 'Import it' });
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer')).toHaveLength(3);
  });

  it('passes an insight on as a Roadmap proposal and does not block', async () => {
    const { rt, item, projectId } = await setup((req) => {
      if (req.role === 'lead') return { answer: 'Input design' };
      return { answer: JSON.stringify({ verdict: 'approved', findings: [{ severity: 'major', kind: 'insight', location: 'errors.ts', evidence: 'The error reporter logs free text that may hold personal data.', fix: 'Add a project-wide rule to scrub personal data from logs. Then audit every logger.' }] }) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const proposals = rt.roadmap.proposals(projectId);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ title: 'Add a project-wide rule to scrub personal data from logs.', reason: 'The error reporter logs free text that may hold personal data.', status: 'pending' });
  });

  it('does not propose again an idea that was dismissed or is already on the Roadmap', async () => {
    const insight = (fix: string) => ({ severity: 'minor', kind: 'insight', location: 'errors.ts', evidence: 'An idea', fix });
    const { rt, item, projectId } = await setup((req) => {
      if (req.role === 'lead') return { answer: 'Input design' };
      return { answer: JSON.stringify({ verdict: 'approved', findings: [insight('Scrub personal data from logs.'), insight('Add a loyalty programme.')] }) };
    });
    await rt.orchestrator.start(item.id, 'person');
    await settle(rt);
    const [scrub, loyalty] = rt.roadmap.proposals(projectId);
    rt.roadmap.dismissIdea(projectId, scrub!.id, 'person');
    rt.roadmap.acceptIdea(projectId, loyalty!.id, 'person');

    const again = rt.workItems.create({ projectId, type: 'subtask', title: 'Validate output', description: 'Design output validation' }, 'person');
    await rt.orchestrator.start(again.id, 'person');
    await settle(rt);
    expect(rt.orchestrator.latestRun(again.id)!.state).toBe('completed');
    expect(rt.roadmap.proposals(projectId)).toEqual([]);
  });
});

const fence = (name: string, body: unknown) => `\n\`\`\`${name}\n${JSON.stringify(body)}\n\`\`\``;

describe('a review decision in an Agent Hub task', () => {
  const active: Array<{ rt: Runtime; dir: string }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const { rt, dir } of active.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
  });

  async function hubTask(reviewer: (req: ExecutionRequest, round: number) => string) {
    const dir = scratchDir();
    let round = 0;
    const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => {
      if (req.phase === 'chat') {
        if (req.prompt.includes('Now write the specification')) return { answer: fence('orqestria-task-spec', {
          title: 'Starter kit', description: 'Adopt the starter kit', acceptance: ['The audit result is in the README'],
          lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '',
        }) };
        if (req.prompt.includes('is stuck:') || req.prompt.includes('Now decide how the stuck work item')) {
          return { answer: `Maya asks who signs off.${fence('orqestria-unblock', { choices: [{ label: 'Maya signs off', instruction: 'Maya\'s approving review is the sign-off; record it in the README.' }], serious: true, why: 'A sign-off is the person\'s call' })}` };
        }
        return { answer: fence('orqestria-task', { title: 'Starter kit', summary: 'Adopt it', consult: [] }) };
      }
      // A Hub task runs as Dynamic since chat tasks prefer it (18d9ee5b): its review is the dynamic step's.
      if (req.role === 'reviewer') return { answer: reviewer(req, req.phase === 'dynamic' ? ++round : 0) };
      return { answer: 'Work evidence.' };
    } });
    const rt = makeRuntime(dir, {}, { backend });
    vi.spyOn(rt.mcp, 'forDecision').mockImplementation(async (provider) => provider === 'codex' ? { disable: [] }
      : provider === 'antigravity' ? { antigravity: { servers: {} }, requireIsolatedHome: true }
      : { claude: { definitions: {}, model: null }, allow: [] });
    active.push({ rt, dir });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Channels',
      // A Dynamic criterion is proven by a passing test run and the reviewer's check: the suite passes here.
      settings: { testCommand: [process.execPath, '-e', 'console.log("audit checked")'] } }, 'test');
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
    rt.agents.create({ name: 'Orion', role: 'Software architect', provider: 'claude-code' }, 'test');
    rt.chat.updateHubSettings(project.id, { onTask: 'go', reviewRounds: 2, restarts: 1 }, 'test');
    const sent = await rt.chat.send(project.id, { message: 'Adopt the starter kit', autonomy: 'autonomous' }, 'test');
    const wait = async (done: () => boolean) => {
      for (let i = 0; i < 200; i++) {
        await rt.chat.idle();
        await rt.orchestrator.waitForIdle();
        if (done()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('The task did not settle');
    };
    const task = () => rt.chat.tasks.list(sent.conversation.id)[0];
    return { rt, backend, project, conversationId: sent.conversation.id, task, wait };
  }

  it('reaches the person, records the decision and shows it to the next reviewers', async () => {
    const approved = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], verified: [1] });
    const { rt, backend, project, task, wait } = await hubTask((_req, round) => (round === 1
      ? JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', kind: 'decision', questionId: 'audit-signoff', criterion: 1, location: 'README.md', evidence: 'Must Maya or the person sign off the audit?', fix: 'Decide who signs off' }], verified: [] })
      : approved));
    await wait(() => task()?.status === 'awaiting_unblock');
    const item = task()!.workItemIds[0]!;
    // The question's id travels with the block, so the record and the next reviewers settle it by id.
    expect(rt.orchestrator.latestRun(item)!.blockedDetail).toMatchObject({ code: 'review_decision', questionIds: ['audit-signoff'] });
    // Only the one review round ran: the decision did not go back to the lead.
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'dynamic')).toHaveLength(1);

    rt.chat.unblock(task()!.id, 0, 'person');
    await wait(() => rt.orchestrator.latestRun(item)!.state === 'completed');
    const doc = rt.knowledge.list(project.id, { workItemId: item }).find((d) => d.canonicalKey === decisionRecordKey(item))!;
    const content = rt.knowledge.latestContent(doc.id)!.content;
    expect(content).toContain('Must Maya or the person sign off the audit?');
    expect(content).toContain('Maya signs off');
    expect(content).toContain('A sign-off is the person\'s call');
    expect(content).toContain('- Id: audit-signoff');
    expect(decidedQuestionIds(rt.knowledge, project.id, item)).toEqual(['audit-signoff']);
    // One writer: the Hub's choice goes through the resume, which records it once.
    expect(content.match(/- Decision:/g)).toHaveLength(1);
    const later = backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'dynamic');
    expect(later).toHaveLength(2);
    expect(later[1]!.prompt).toContain('Decisions scoped to this work item');
    expect(later[1]!.prompt).toContain('Maya signs off');
  });

  it('settles a reviewer\'s decision finding by an id the hub decided', async () => {
    const approved = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], verified: [1] });
    const { rt, backend, project, task, wait } = await hubTask((_req, round) => (round === 1
      ? JSON.stringify({ verdict: 'changes_requested', findings: [{ severity: 'major', kind: 'decision', questionId: 'audit-signoff', criterion: 1, location: 'README.md', evidence: 'Must Maya or the person sign off the audit?', fix: 'Decide who signs off' }], verified: [] })
      : approved));
    recordHubDecisions(rt.knowledge, { projectId: project.id, conversationId: 'earlier', title: 'Audits', decidedBy: 'Orion', decisions: [{ questionId: 'audit-signoff', class: 'taste', choice: 'Maya signs off', why: 'She reviews it', basis: 'goals', reversible: true }] });
    await wait(() => ['done', 'awaiting_unblock'].includes(task()?.status ?? ''));
    // Decided in the hub: the finding is a note, the run never blocks on it, nobody is asked.
    expect(task()!.status).toBe('done');
    expect(rt.orchestrator.latestRun(task()!.workItemIds[0]!)!.state).toBe('completed');
    expect(backend.calls.filter((c) => c.role === 'reviewer' && c.phase === 'dynamic').length).toBeGreaterThanOrEqual(1);
  });

  it('shows an insight under a task note in the conversation, as a proposal to accept or dismiss', async () => {
    const { rt, conversationId, task, wait } = await hubTask(() => JSON.stringify({ verdict: 'approved', findings: [{ severity: 'minor', kind: 'insight', location: 'errors.ts', evidence: 'Logs may hold personal data.', fix: 'Scrub personal data from all logs.' }], verified: [1] }));
    const insightNote = () => rt.chat.messages(conversationId).find((x) => x.kind === 'note' && x.note?.kind === 'review_insights');
    await wait(() => Boolean(insightNote()));
    const note = insightNote();
    expect(note?.roadmapIdeas.map((idea) => idea.title)).toEqual(['Scrub personal data from all logs.']);
  });
});
