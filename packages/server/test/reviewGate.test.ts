/**
 * The review step is the quality gate: criteria the lead can make true, a reviewer's approval as
 * its sign-off, runtime proof left to the orchestrator, and a person deciding as soon as the same
 * blocking finding comes back.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import type { ChatTask } from '../src/chatTasks.ts';
import { HUB_TASK_DEFAULTS, specPrompt, unblockDiagnosisPrompt } from '../src/chatTasks.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { ACCEPTANCE_CRITERIA_RULE } from '../src/executionPolicy.ts';
import type { Project } from '../src/projects.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import { buildLeadPrompt, buildReviewerPrompt } from '../src/workflow/prompts.ts';
import { aggregate, parseReview, type StoredReview } from '../src/workflow/reviews.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const agent: Agent = {
  id: 'yara', name: 'Yara', role: 'Security reviewer', persona: {}, avatarUrl: null, provider: 'codex',
  preferredModel: null, fallbackModels: [], fallbackEngines: [], preferredEffort: null, active: true, system: null, createdAt: '2026-10-29T00:00:00Z', updatedAt: '2026-10-29T00:00:00Z',
};
const project: Project = {
  id: 'p1', name: 'Demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 0, settings: {}, status: 'active',
  createdAt: '2026-10-29T00:00:00Z', updatedAt: '2026-10-29T00:00:00Z',
};
const item: WorkItem = {
  id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Adopt the starter kit', description: 'Adopt it.',
  acceptance: ['The audit result is recorded in the README, with Yara\'s approval.'],
  priority: 'medium', state: 'running', template: 'task', preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [],
  approvalPhases: [], pinnedSkillIds: [], pinnedDocumentIds: [], source: 'agent', version: 1,
  createdAt: '2026-10-29T00:00:00Z', updatedAt: '2026-10-29T00:00:00Z', archivedAt: null, runPolicy: {}, chatConversationId: null, briefAuthor: null, evidence: [], acceptanceChecks: null, dynamicContract: null, dynamicState: {},
};
const major = { severity: 'major' as const, location: 'README.md', evidence: 'The approval is pending', fix: 'Record it' };

describe('acceptance criteria the lead can make true', () => {
  it.each(['a shipment tracker', 'a document export'])('keeps later host lifecycle actions out of the pre-integration gate for %s', title => {
    const prompt = specPrompt({ title } as ChatTask, true, ['Yara (Quality reviewer)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    expect(prompt).toContain('Do not put a later host lifecycle action into a pre-integration acceptance criterion');
    expect(prompt).toContain('Keep those delivery obligations in the task description');
    expect(prompt).toContain('never claim they have happened from branch evidence');
  });
  it.each(['a booking demo', 'an order-import test'])('keeps requested synthetic data out of owner decisions for %s', description => {
    const sample = { ...item, title: description, description: `Build ${description} with clearly fictitious sample data.` };
    for (const prompt of [
      buildLeadPrompt({ agent, project, item: sample, phase: resolveStep('planning'), attempt: 1, context: [], findings: [], humanNotes: [] }),
      buildReviewerPrompt({ agent, item: sample, phase: resolveStep('implementation'), artifact: { kind: 'change', content: 'diff', hash: 'abc' } }),
      unblockDiagnosisPrompt({ title: description, autonomy: 'autonomous' } as ChatTask, sample, 'Sample values missing', []),
    ]) {
      expect(prompt).toContain('choose labelled synthetic examples');
      expect(prompt).toContain('No real customer data or owner decision for samples');
      expect(prompt).toContain('Never replace required real records');
    }
  });
  it('turns a sign-off into a reviewer assignment, not a criterion', () => {
    expect(ACCEPTANCE_CRITERIA_RULE).toContain('the lead can make true');
    expect(ACCEPTANCE_CRITERIA_RULE).toContain('reviewer');
  });
  it('distinguishes an agent restriction from a decision already made by its owner', () => {
    const plan = buildLeadPrompt({ agent, project, item, phase: resolveStep('planning'), attempt: 1, context: [], findings: [], humanNotes: [] });
    expect(plan).toContain('Honor the person’s authorized choices');
    expect(plan).toContain('asking only about unresolved business outcomes');
  });

  it('is in every prompt that writes work-item acceptance criteria', () => {
    const plan = buildLeadPrompt({ agent, project, item, phase: resolveStep('planning'), attempt: 1, context: [], findings: [], humanNotes: [] });
    const spec = specPrompt({ title: 'Adopt the starter kit' } as ChatTask, true, ['Yara (Security reviewer)'], [], HUB_TASK_DEFAULTS, 10, undefined, { draftGoals: false });
    const unblock = unblockDiagnosisPrompt({ title: 'Base', autonomy: 'autonomous' } as ChatTask, item, 'Blocked', []);
    for (const prompt of [plan, spec, unblock]) expect(prompt).toContain(ACCEPTANCE_CRITERIA_RULE);
  });
});

describe('the reviewer prompt', () => {
  const review = (extra: Partial<Parameters<typeof buildReviewerPrompt>[0]> = {}) => buildReviewerPrompt({
    agent, item, phase: resolveStep('implementation'), artifact: { kind: 'change', content: 'diff --git a/x b/x', hash: 'abcdef0123456789' }, ...extra,
  });

  it('takes a named member\'s approving verdict as the sign-off a criterion asks for', () => {
    const prompt = review();
    expect(prompt).toContain('approval or sign-off of a named team member');
    expect(prompt).toContain('is met by that member\'s approving verdict in this review');
    expect(prompt).toContain('do not block because a file says the approval is still pending');
  });

  it('leaves runtime proof to the orchestrator after review', () => {
    const prompt = review({ declaredScreens: null });
    expect(prompt).toContain('Runtime proof is the orchestrator\'s');
    expect(prompt).toContain('Do not block because a test run, a check result, a capture or a screenshot is missing or was not observed');
    // A format problem alone never costs a round (blockRetry.ts): the orchestrator asks the author for the block.
    expect(prompt).toContain('A missing or malformed screen declaration or check-definition block is not, by itself, a blocking review finding');
    expect(prompt).toContain('the orchestrator asks the author to supply or correct the block');
    expect(prompt).toContain('a passing unrelated check is not proof');
  });

  it('numbers the findings of the previous round and asks to name the one reported again', () => {
    const prompt = review({ revision: { attempt: 2, findings: [major, { ...major, severity: 'minor', evidence: 'A typo' }], changes: '' } });
    expect(prompt).toContain('F1 [major] README.md The approval is pending');
    expect(prompt).toContain('set "repeats" to its number');
    expect(prompt).not.toContain('F2 [minor]');
  });

  it('reads the number of a repeated finding from the review', () => {
    expect(parseReview(JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, repeats: 'F1' }] }))?.findings[0]?.repeats).toBe('F1');
  });

  it('keeps the plain review summary separate from technical verification details and strips CLI goal markers', () => {
    const prompt = review({ writes: true });
    expect(prompt).toContain('In "details" name every command you ran with its result');
    expect(prompt).toContain('with no file paths, commands, tool names or ids');
    const parsed = parseReview(JSON.stringify({
      verdict: 'approved',
      summary: 'I checked the patient appointment reminder schedule and approved it. Patients now receive one reminder before their visit without duplicate messages. <!-- GOAL_COMPLETE -->',
      details: 'Ran pytest tests/test_reminders.py (18 passed, 0 failed); inspected src/reminders/worker.py and left all files unchanged. <!-- GOAL_COMPLETE -->',
      findings: [],
    }));
    expect(parsed?.summary).toBe(
      'I checked the patient appointment reminder schedule and approved it. Patients now receive one reminder before their visit without duplicate messages.\n\n'
      + 'Ran pytest tests/test_reminders.py (18 passed, 0 failed); inspected src/reminders/worker.py and left all files unchanged.',
    );
  });
});

describe('a blocking finding that comes back', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.close();
    if (dir) cleanup(dir);
    dir = undefined;
  });

  async function setup(script: ScriptFn) {
    dir = scratchDir();
    const backend = new ScriptedBackend({ script });
    const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture' });
    runtimes.push(rt);
    const repo = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    rt.agents.create({ name: 'Lead', role: 'Software architect', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Reviewer', role: 'Code reviewer', provider: 'codex' }, 'test');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [{ type: 'design', reviewerCount: 1, revisionRounds: 5 }] }, small.version, 'test');
    const work = rt.workItems.create({ projectId: repo.id, type: 'subtask', title: 'Validate input', description: 'Design input validation', runPolicy: { restarts: 2 } }, 'person');
    return { rt, backend, item: work };
  }

  it('goes to a person on its first repeat, without spending revision rounds or restarts', async () => {
    let leads = 0;
    const { rt, backend, item: work } = await setup((req) => {
      if (req.role === 'lead') return { answer: `Input design ${++leads}` };
      const finding = leads === 1 ? major : { ...major, evidence: 'The README still says the approval is pending', repeats: 'F1' };
      return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [finding] }) };
    });
    await rt.orchestrator.start(work.id, 'person');
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setImmediate(resolve));
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toMatchObject({ code: 'review_repeated', phase: 'design', findings: ['README.md: The README still says the approval is pending'] });
    expect(backend.calls).toHaveLength(4);
    expect(run.budget.restartsUsed ?? 0).toBe(0);
  });

  it('shows the person the whole repeated finding, not its first 300 characters', async () => {
    const evidence = 'The migration 0042 still drops the legacy_orders table before copying its rows. '.repeat(6)
      + 'Copy the rows into orders first, then drop the table in a later migration.';
    let leads = 0;
    const { rt, item: work } = await setup((req) => {
      if (req.role === 'lead') return { answer: `Input design ${++leads}` };
      const finding = leads === 1 ? major : { ...major, evidence, repeats: 'F1' };
      return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [finding] }) };
    });
    await rt.orchestrator.start(work.id, 'person');
    await rt.orchestrator.waitForIdle();
    await new Promise((resolve) => setImmediate(resolve));
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.blockedDetail).toMatchObject({ code: 'review_repeated', findings: [`README.md: ${evidence}`] });
  });

  it('keeps revising when the reviewer reports something new', async () => {
    let leads = 0;
    const { rt, item: work } = await setup((req) => {
      if (req.role === 'lead') return { answer: `Input design ${++leads}` };
      if (leads >= 3) return { answer: JSON.stringify({ verdict: 'approved', findings: [] }) };
      return { answer: JSON.stringify({ verdict: 'changes_requested', findings: [{ ...major, evidence: `Problem ${leads}` }] }) };
    });
    await rt.orchestrator.start(work.id, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(work.id)!.state).toBe('completed');
  });

  it('hands off a repeated cause:code finding to a lead of the challenger model family at strong tier, completing with 0 extra rounds', async () => {
    dir = scratchDir();
    let leadRound = 0;
    const backend = new ScriptedBackend({
      script: (req) => {
        if (req.role === 'lead') {
          leadRound++;
          mkdirSync(join(req.cwd, 'src'), { recursive: true });
          writeFileSync(join(req.cwd, 'src/auth.ts'), `export const expired = (exp: number, now: number) => ${leadRound < 3 ? 'exp <= now' : 'exp < now'}; // round ${leadRound}\n`);
          return { answer: `LEAD-SELF-SUMMARY: Implementation attempt ${leadRound} by ${req.agent.name} (${req.agent.provider}:${req.model})` };
        }
        // Round 1: Challenge reviewer on codex reports a blocking cause: 'code' defect F1.
        if (leadRound === 1) {
          return {
            answer: JSON.stringify({
              verdict: 'changes_requested',
              findings: [{ severity: 'major', cause: 'code', location: 'src/auth.ts:14', evidence: 'Token expiry check uses <= instead of <', fix: 'Use < for expiry comparison' }],
            }),
          };
        }
        // Round 2: Same claude-code lead escalated to strong (opus), but still repeats F1.
        if (leadRound === 2) {
          return {
            answer: JSON.stringify({
              verdict: 'changes_requested',
              findings: [{ severity: 'major', cause: 'code', location: 'src/auth.ts:14', evidence: 'Token expiry check still uses <=', fix: 'Use < for expiry comparison', repeats: 'F1' }],
            }),
          };
        }
        // Round 3: Cross-provider lead on codex fixes F1 and reviewers approve.
        return { answer: JSON.stringify({ verdict: 'approved', findings: [] }) };
      },
    });
    const rt = makeRuntime(dir, {}, { backend, arenaProtocol: 'fixture' });
    runtimes.push(rt);
    const repo = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    // Team:
    // - Alpha (claude-code developer, sorts first alphabetically -> initial lead)
    // - Amber (claude-code developer, sorts before Zeta -> must be skipped in favor of cross-provider!)
    // - Beta (antigravity developer -> cross-provider, but not the challenger's family)
    // - Zeta (codex developer -> matches the challenge reviewer's codex family!)
    // - Challenger (codex code reviewer)
    rt.agents.create({ name: 'Alpha', role: 'Backend developer, developer', provider: 'claude-code', modelSelection: 'auto' } as never, 'test');
    rt.agents.create({ name: 'Amber', role: 'Backend developer, developer', provider: 'claude-code', modelSelection: 'auto' } as never, 'test');
    rt.agents.create({ name: 'Beta', role: 'Backend developer, developer', provider: 'antigravity', modelSelection: 'auto' } as never, 'test');
    const zeta = rt.agents.create({ name: 'Zeta', role: 'Backend developer, developer', provider: 'codex', modelSelection: 'auto' } as never, 'test');
    const challenger = rt.agents.create({ name: 'Challenger', role: 'Code reviewer', provider: 'codex' }, 'test');
    const small = rt.workflows.get('small');
    rt.workflows.save('small', {
      ...small,
      steps: [{ type: 'implementation', reviewerCount: 1, reviewerIds: [challenger.id], reviewerModes: ['challenge'], revisionRounds: 3 }],
    }, small.version, 'test');
    const work = rt.workItems.create({ projectId: repo.id, type: 'subtask', title: 'Fix token expiry', description: 'Check token expiry' }, 'person');

    await rt.orchestrator.start(work.id, 'person');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(work.id)!;
    expect(run.state).toBe('completed');
    const leadCalls = backend.calls.filter((c) => c.role === 'lead');
    expect(leadCalls.map((c) => [c.agent.name, c.agent.provider, c.model])).toEqual([
      ['Alpha', 'claude-code', 'sonnet'],
      ['Alpha', 'claude-code', 'opus'],
      ['Zeta', 'codex', 'gpt-6-astra'],
    ]);
    const handoff = rt.events.readAfter({ projectId: repo.id, limit: 5000 }).find((e) => e.type === 'execution.handoff');
    expect(handoff?.payload).toMatchObject({ toAgentId: zeta.id, reason: 'repeated code finding' });
    expect(rt.workItems.get(work.id).runPolicy).toMatchObject({ weight: 'heavy', weightRaise: { by: 'repeated_finding', detail: 'review_repeated' } });
  });
});

describe('a finding about an unseated teammate', () => {
  it('turns a task_description finding about an unseated teammate into one decision', () => {
    const finding = { severity: 'major', kind: 'fix', requirement: 'task_description', location: 'docs/x.md §13', evidence: 'The obligation: "Cleo leads the closing". Cleo did not contribute.', fix: 'Attach Cleo\'s closing.' };
    const review = { reviewerAgentId: 'dex', provider: 'codex', verdict: 'changes_requested', summary: '', findings: [finding], artifactHash: 'h', missingSkills: [] } as unknown as StoredReview;
    const out = aggregate([review], 1, (id) => id, 'balanced', { unseatedTeammates: ['Cleo'] });
    expect(out.findings).toEqual([]);
    expect(out.decisions).toMatchObject([{ kind: 'decision', questionId: 'seat-cleo' }]);
    expect(out.blocking).toBe(true);
    const seated = aggregate([review], 1, (id) => id, 'balanced', { unseatedTeammates: [] });
    expect(seated.findings).toHaveLength(1);
    expect(seated.decisions).toEqual([]);
  });
});
