import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings, WorkflowInput } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRoadmapRuntime, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

/** Default script: write phases change a file, reviewers approve, documents echo the phase. */
const cooperative = (overrides: Partial<Record<'lead' | 'reviewer', ScriptFn>> = {}): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return overrides.reviewer ? overrides.reviewer(req) : { answer: APPROVE };
  if (overrides.lead) return overrides.lead(req);
  if (req.mode === 'workspace_write') {
    const path = req.phase === 'documentation' ? 'docs/documentation.md' : `${req.phase}.txt`;
    if (req.phase === 'documentation') mkdirSync(join(req.cwd, 'docs'), { recursive: true });
    writeFileSync(join(req.cwd, path), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

async function setup(script: ScriptFn, options: { agents?: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }>; settings?: Record<string, unknown> } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, ...(options.settings ? { settings: options.settings } : {}) }, 'test');
  const team = options.agents ?? [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
    { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
  ];
  const agents = team.map((a) => rt.agents.create({ role: 'Engineer', ...a, preferredModel: a.preferredModel ?? null, fallbackModels: a.fallbackModels ?? [] } as never, 'test'));
  return { rt, backend, project, repo, agents, byName: (n: string) => agents.find((a) => a.name === n)! };
}

const reviewerCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'reviewer' && (!phase || c.phase === phase));

/** Keeps both sides of every conflict in shared.txt, as a merge-resolution lead would. */
function resolveConflict(cwd: string): void {
  const path = join(cwd, 'shared.txt');
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n?/gm, (_m, ours: string, theirs: string) => ours + theirs));
}

/** Saves the built-in `key` with `change` applied to the steps it names. */
function editSteps(rt: Runtime, key: string, change: Partial<Record<StepSettings['type'], Partial<StepSettings>>>, extra: Pick<WorkflowInput, 'budget' | 'automatic'> = {}) {
  const current = rt.workflows.get(key);
  const steps = current.steps.map((s) => (change[s.type] ? { ...s, ...change[s.type] } : s));
  return rt.workflows.save(key, { ...current, steps, ...extra }, current.version, 'u');
}

describe('Runs and their workflow', () => {
  it('finishes a default small task with only the implementation lead and one reviewer', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(run.phases).toEqual(['implementation', 'testing']);
    expect(run.steps?.testing?.tests?.scope).toBe('affected');
    expect(backend.calls.map(({ role, phase }) => ({ role, phase }))).toEqual([
      { role: 'lead', phase: 'implementation' }, { role: 'reviewer', phase: 'implementation' },
    ]);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps an in-flight legacy snapshot when the untouched small seed is upgraded', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const legacySteps = [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }];
    rt.db.prepare("UPDATE workflows SET description = ?, steps = ?, version = 1 WHERE key = 'small'").run(
      'Focused, well-scoped changes, subtasks or small improvements that go straight to TDD implementation, testing and documentation without separate spec/design steps.', JSON.stringify(legacySteps));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    rt.workflows.ensureBuiltIns();
    expect(rt.workflows.get('small').version).toBe(2);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ phases: legacySteps.map((step) => step.type), workflowVersion: 1, state: 'completed' });
    expect(reviewerCalls(backend, 'implementation')).toHaveLength(2);
    expect(reviewerCalls(backend, 'documentation')).toHaveLength(2);
  });
  it('keeps its snapshot when the workflow is edited during the run', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const original = rt.workflows.get('small');
    rt.workflows.save('small', { ...original, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, original.version, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    const small = rt.workflows.get('small');
    // Documentation runs long after the edit: it would see the edit if the run read the workflow live.
    rt.workflows.save('small', { ...small, steps: small.steps.map((s) => (s.type === 'implementation' || s.type === 'documentation' ? { ...s, reviewerCount: 1 } : s)) }, small.version, 'u');
    await rt.orchestrator.waitForIdle();
    expect(reviewerCalls(backend, 'implementation')).toHaveLength(2);
    expect(reviewerCalls(backend, 'documentation')).toHaveLength(2);
    expect(rt.orchestrator.latestRun(item.id)!.workflowVersion).toBe(small.version);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('uses the step’s reviewer count and board column', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const saved = editSteps(rt, 'small', { implementation: { reviewerCount: 1, boardState: 'validating' } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(run).toMatchObject({ template: 'small', workflowId: saved.id, workflowVersion: saved.version });
    expect(run.steps?.implementation).toMatchObject({ reviewerCount: 1, boardState: 'validating' });
    expect(reviewerCalls(backend, 'implementation')).toHaveLength(1);
    expect(reviewerCalls(backend, 'documentation')).toHaveLength(0);
    // The card was in Validating before the implementation's lead started.
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    const toValidating = events.findIndex((e) => e.type === 'work_item.state_changed' && e.payload.workItemId === item.id && e.payload.to === 'validating');
    const implementationStarted = events.findIndex((e) => e.type === 'execution.started' && e.payload.phase === 'implementation' && e.payload.role === 'lead');
    expect(toValidating).toBeGreaterThan(-1);
    expect(toValidating).toBeLessThan(implementationStarted);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('starts the type default when the item’s workflow was archived', async () => {
    const { rt, project } = await setup(cooperative());
    const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'T', acceptance: ['a'], template: custom.key }, 'u');
    rt.workflows.archive(custom.key, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    expect(run.template).toBe('small');
    const started = rt.events.readAfter({ projectId: project.id, limit: 500 }).find((e) => e.type === 'run.started')!;
    expect(started.payload).toMatchObject({ template: 'small', workflowVersion: rt.workflows.get('small').version, fellBackFrom: custom.key });
    await rt.orchestrator.waitForIdle();
  });

  it('runs a custom workflow and says nothing of a fall back', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const custom = rt.workflows.create({ fromKey: 'small' }, 'u');
    rt.workflows.save(custom.key, { ...custom, steps: custom.steps.filter((s) => s.type !== 'documentation') }, custom.version, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'T', acceptance: ['a'], template: custom.key }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(run).toMatchObject({ template: custom.key, phases: ['implementation', 'testing'] });
    expect(rt.events.readAfter({ projectId: project.id, limit: 500 }).find((e) => e.type === 'run.started')!.payload).not.toHaveProperty('fellBackFrom');
    expect(reviewerCalls(backend, 'documentation')).toHaveLength(0);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('takes the budget from the workflow when the project sets none', async () => {
    const { rt, project } = await setup(cooperative());
    editSteps(rt, 'small', {}, { budget: 12 });
    const startOne = async (options: { maxExecutions?: number } = {}) => {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
      await rt.orchestrator.start(item.id, 'u', options);
      await rt.orchestrator.waitForIdle();
      return rt.orchestrator.latestRun(item.id)!.budget.maxExecutions;
    };
    expect(await startOne()).toBe(12);
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, maxExecutionsPerRun: 30 } }, 'u');
    expect(await startOne()).toBe(30);
    expect(await startOne({ maxExecutions: 7 })).toBe(7);
  });

  it('ends a workflow whose last step is planning in Validating', async () => {
    const plan = JSON.stringify({ items: [
      { key: 'api', title: 'API endpoint', acceptance: ['returns 200'] },
      { key: 'ui', title: 'UI view', dependsOn: ['api'] },
    ] });
    const { rt, project } = await setup(cooperative({
      lead: (req) => (req.phase === 'planning' ? { answer: plan } : (writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n'), { answer: 'ok' })),
    }), { settings: { autoStartPlanned: false } });
    // A copy of the epic workflow: what counts is the last step, not the built-in key.
    const custom = rt.workflows.create({ fromKey: 'epic' }, 'u');
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Status page', description: 'A public page that shows whether the service is up.', template: custom.key }, 'u');
    await rt.orchestrator.start(epic.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(epic.id)).toMatchObject({ template: custom.key, state: 'completed' });
    expect(rt.workItems.get(epic.id).state).toBe('validating');
    expect(rt.workItems.children(epic.id).map((c) => c.title).sort()).toEqual(['API endpoint', 'UI view']);
  });

  it('gives an automatic step the settings saved for it', async () => {
    const title = (prompt: string) => /Work item \([^)]*\): (.+)/.exec(prompt)?.[1] ?? '';
    // Two items write the same file differently, so the work that depends on both starts with a conflict.
    const { rt, backend, project } = await setup(cooperative({
      lead: (req) => {
        if (req.phase === 'merge_resolution') resolveConflict(req.cwd);
        else if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'shared.txt'), `${title(req.prompt)}\n`);
        return { answer: `# ${req.phase}\n\nDone.` };
      },
    }));
    const saved = editSteps(rt, 'small', {}, { automatic: { merge_resolution: { type: 'merge_resolution', reviewerCount: 1 } } });
    const subtask = (name: string, dependsOn: string[] = []) => rt.workItems.create({ projectId: project.id, type: 'subtask', title: name, acceptance: ['shared.txt names it'], dependsOn }, 'u');
    const a = subtask('Write A');
    const b = subtask('Write B');
    // Both at once: a run that finishes would otherwise pull the other one from the Backlog.
    for (const item of [a, b]) await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    const both = subtask('Write both', [a.id, b.id]);
    const run = await rt.orchestrator.start(both.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(run).toMatchObject({ phases: ['merge_resolution', 'implementation', 'testing'], workflowVersion: saved.version });
    expect(run.steps?.merge_resolution).toEqual({ type: 'merge_resolution', reviewerCount: 1 });
    expect(reviewerCalls(backend, 'merge_resolution')).toHaveLength(1);
    expect(reviewerCalls(backend, 'implementation').filter((c) => title(c.prompt) === 'Write both')).toHaveLength(1);
    expect(rt.workItems.get(both.id).state).toBe('done');
  });

  it('gives new work the Merge resolution gate its workflow sets, and waits for a person after the merge', async () => {
    const title = (prompt: string) => /Work item \([^)]*\): (.+)/.exec(prompt)?.[1] ?? '';
    const { rt, project } = await setup(cooperative({
      lead: (req) => {
        if (req.phase === 'merge_resolution') resolveConflict(req.cwd);
        else if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'shared.txt'), `${title(req.prompt)}\n`);
        return { answer: `# ${req.phase}\n\nDone.` };
      },
    }));
    editSteps(rt, 'small', {}, { automatic: { merge_resolution: { type: 'merge_resolution', gate: true } } });
    const subtask = (name: string, dependsOn: string[] = []) => rt.workItems.create({ projectId: project.id, type: 'subtask', title: name, acceptance: ['shared.txt names it'], dependsOn }, 'u');
    const a = subtask('Write A');
    const b = subtask('Write B');
    expect(a.approvalPhases).toEqual(['merge_resolution']);
    for (const item of [a, b]) await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    // Without dependencies to merge there is no Merge resolution, so nothing waits.
    expect([a, b].map((item) => rt.workItems.get(item.id).state)).toEqual(['done', 'done']);

    const both = subtask('Write both', [a.id, b.id]);
    const run = await rt.orchestrator.start(both.id, 'u');
    await rt.orchestrator.waitForIdle();
    expect(run.phases[0]).toBe('merge_resolution');
    expect(rt.orchestrator.getRun(run.id).state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending').map((approval) => approval.phase)).toEqual(['merge_resolution']);
    expect(rt.orchestrator.attempts(run.id).map((attempt) => attempt.phase)).not.toContain('implementation');
  });

  it('keeps automatic settings in their own slot, whatever type they name', async () => {
    const { rt, backend, project } = await setup(cooperative());
    // A row that names another step type for Preview's settings, as validation now refuses to save.
    rt.db.prepare("UPDATE workflows SET automatic = ? WHERE key = 'small'").run(JSON.stringify({ preview: { type: 'implementation', reviewerCount: 3, boardState: 'validating' } }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(run.steps?.implementation).toMatchObject({ type: 'implementation', tdd: true, reviewerCount: 1 });
    expect(run.steps?.preview).toEqual({ type: 'preview', reviewerCount: 3, boardState: 'validating' });
    expect(reviewerCalls(backend, 'implementation')).toHaveLength(1);
    // The card stayed in Running while the implementation's lead worked.
    const events = rt.events.readAfter({ projectId: project.id, limit: 5000 });
    const toValidating = events.findIndex((e) => e.type === 'work_item.state_changed' && e.payload.workItemId === item.id && e.payload.to === 'validating');
    const implementationStarted = events.findIndex((e) => e.type === 'execution.started' && e.payload.phase === 'implementation' && e.payload.role === 'lead');
    expect(toValidating).toBeGreaterThan(implementationStarted);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('resolves the steps of a run started before workflows from the step types', async () => {
    const { rt, backend, project } = await setup(cooperative());
    const small = rt.workflows.get('small');
    rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation', reviewerCount: 1 }] }, small.version, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    const run = await rt.orchestrator.start(item.id, 'u');
    // As a run from before this change: no workflow and no snapshot.
    rt.db.prepare('UPDATE runs SET workflow_id = NULL, workflow_version = NULL, steps = NULL WHERE id = ?').run(run.id);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ workflowId: null, workflowVersion: null, steps: null, state: 'completed' });
    expect(reviewerCalls(backend, 'documentation')).toHaveLength(2);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps Roadmap maintenance, Roadmap criteria, screen declarations and reviewer write access out of merge_resolution, and preserves the 2-parent merge commit across revisions', async () => {
    dir = scratchDir();
    let mergeReviews = 0;
    let partId = '';
    const backend = new ScriptedBackend({
      script: async (req) => {
        if (req.prompt.includes('Classify this authorized work item')) {
          return { answer: JSON.stringify({ kind: 'existing', itemIds: [partId] }) };
        }
        if (req.role === 'reviewer') {
          if (req.phase === 'merge_resolution' && ++mergeReviews === 1) {
            return {
              answer: JSON.stringify({
                verdict: 'changes_requested',
                summary: 'Normalize the conflict separator in shared.txt.',
                findings: [{ severity: 'major', kind: 'fix', location: 'shared.txt:1', evidence: 'Conflict ordering needs adjustment', fix: 'Order A before B' }],
              }),
            };
          }
          return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [], verified: [1] }) };
        }
        if (req.phase === 'merge_resolution') {
          resolveConflict(req.cwd);
          if (mergeReviews >= 1) writeFileSync(join(req.cwd, 'shared.txt'), 'Write A\nWrite B\n');
          return { answer: 'Resolved conflict in shared.txt.' };
        }
        const title = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1] ?? '';
        writeFileSync(join(req.cwd, 'shared.txt'), `${title}\n`);
        const version = rt.roadmap.plan(rt.projects.list()[0]!.id).version;
        return {
          answer: [
            'Implemented.',
            '```orqestria-screens',
            '[]',
            '```',
            '```orqestria-roadmap-changes',
            JSON.stringify({ requestId: `${title}-rm`, expectedVersion: version, changes: [{ op: 'update', itemId: partId, sourcePaths: ['shared.txt'] }] }),
            '```',
          ].join('\n'),
        };
      },
    });
    const rt = makeRoadmapRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const repo = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: repo }, 'test');
    rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
    partId = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ledger', committed: true, sources: [{ kind: 'code', path: 'shared.txt' }] }, 'test').id;
    const criterion = rt.roadmap.addCriterion(project.id, partId, 'shared.txt records the ledger entry', 'test');

    editSteps(rt, 'small', {}, { automatic: { merge_resolution: { type: 'merge_resolution', reviewerCount: 1 } } });
    const mk = (name: string, dependsOn: string[] = []) => {
      return rt.workItems.create({
        projectId: project.id, type: 'subtask', title: name, acceptance: ['shared.txt names it'], dependsOn,
        roadmap: { kind: 'existing', itemIds: [partId] },
      }, 'u');
    };
    const a = mk('Write A');
    const b = mk('Write B');
    for (const item of [a, b]) await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const both = mk('Write both', [a.id, b.id]);
    await rt.orchestrator.start(both.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(both.id).state).toBe('done');
    const mergeLeads = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'merge_resolution');
    const mergeReviewers = reviewerCalls(backend, 'merge_resolution');
    expect(mergeLeads).toHaveLength(2);
    expect(mergeReviewers).toHaveLength(2);
    for (const call of [...mergeLeads, ...mergeReviewers]) {
      expect(call.prompt).not.toContain('ROADMAP MAINTENANCE REQUIRED');
      expect(call.prompt).not.toContain('ROADMAP CHANGE SET');
      expect(call.prompt).not.toContain('ROADMAP CRITERIA THIS WORK SERVES');
      expect(call.prompt).not.toContain('AUTHOR SCREEN DECLARATIONS');
    }
    for (const rev of mergeReviewers) {
      expect(rev.mode).toBe('read_only');
      expect(rev.prompt).toContain('Merge ');
      expect(rev.prompt).toContain('Parents ');
    }
    // After 2 attempts of merge_resolution, the merge commit recorded by finishMerge still has 2 parents.
    const mergeResolved = rt.events.readAfter({ projectId: project.id, limit: 5000 }).find((e) => e.type === 'worktree.merge_resolved' && e.payload.workItemId === both.id)!;
    const wt = rt.worktrees.forWorkItem(both.id)!;
    const parents = (await gitText(wt.path, ['rev-list', '--parents', '-n', '1', String(mergeResolved.payload.sha)])).trim().split(' ');
    expect(parents.length).toBe(3);
  }, 30_000);
});
