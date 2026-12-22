import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir, seedReviewRound } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const MAJOR = () =>
  JSON.stringify({ verdict: 'changes_requested', summary: 'broken', findings: [{ severity: 'major', location: 'login.ts:12', evidence: 'login.ts:12 returns 500 for valid users', fix: 'handle it' }] });

/** Default script: write phases change a file, reviewers approve, documents echo the phase. */
const cooperative = (overrides: Partial<Record<'lead' | 'reviewer', ScriptFn>> = {}): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return overrides.reviewer ? overrides.reviewer(req) : { answer: APPROVE };
  if (overrides.lead) return overrides.lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

type Member = Partial<Agent> & { name: string; provider: Agent['provider'] };

async function setup(script: ScriptFn, options: { team?: Member[]; arena?: boolean } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  // The tests of one lead's rounds leave the Best-of-2 challenger out; the ones about it ask for it.
  const rt = makeRuntime(dir, {}, { backend, arenaProtocol: options.arena ? 'script' : 'fixture' });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  const team: Member[] = options.team ?? [
    // Shipped roles carry the role kinds Auto allocation ranks by (roleKinds.ts); Orion's own role has none.
    { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Open-source adoption and supply-chain reviewer', provider: 'codex' },
    { name: 'Nova', role: 'Tester, reviewer, researcher', provider: 'antigravity' },
    { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
  ];
  const agents = team.map((a) => rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test'));
  const byName = (n: string) => agents.find((a) => a.name === n)!;
  return { rt, backend, project, byName, leo: byName('Leo'), maya: byName('Maya'), nova: byName('Nova'), orion: byName('Orion') };
}

const leadCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'lead' && (!phase || c.phase === phase));
const reviewerCalls = (b: ScriptedBackend, phase?: string) => b.calls.filter((c) => c.role === 'reviewer' && (!phase || c.phase === phase));

/** The runs of a Best-of-2 challenger: beside the attempt's lead, in a worktree of its own. */
const challengerCalls = (b: ScriptedBackend) => b.calls.filter((c) => c.role === 'lead' && basename(c.cwd).startsWith('_speculative-'));

/** Saves the built-in `small` with `change` laid over the steps it names. */
function editSteps(rt: Runtime, change: Partial<Record<StepSettings['type'], Partial<StepSettings>>>) {
  const current = rt.workflows.get('small');
  const steps = current.steps.map((s) => (change[s.type] ? { ...s, ...change[s.type] } : s));
  return rt.workflows.save('small', { ...current, steps }, current.version, 'u');
}

/** The attempt of the implementation step the run started with. */
function implementation(rt: Runtime, itemId: string) {
  const run = rt.orchestrator.latestRun(itemId)!;
  return rt.orchestrator.attempts(run.id).find((a) => a.phase === 'implementation')!;
}

describe('Lead, reviewers and revision rounds set on a step', () => {
  it('leads the step with the agent set on it', async () => {
    const { rt, backend, project, orion } = await setup(cooperative());
    editSteps(rt, { implementation: { lead: orion.id } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(leadCalls(backend, 'implementation')[0]!.agent.name).toBe('Orion');
    expect(implementation(rt, item.id).selection).toMatchObject({ lead: { agentId: orion.id, reason: 'lead set on this step in the workflow' } });
    expect(implementation(rt, item.id).selection).not.toHaveProperty('stepLeadSkipped');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('falls back to the rules when the step’s lead is gone', async () => {
    const { rt, backend, project, orion } = await setup(cooperative());
    editSteps(rt, { implementation: { lead: orion.id } });
    rt.agents.update(orion.id, { active: false }, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    const leads = leadCalls(backend, 'implementation').map((c) => c.agent.name);
    expect(leads.length).toBeGreaterThan(0);
    expect(leads).not.toContain('Orion');
    expect(implementation(rt, item.id).selection.lead).not.toMatchObject({ reason: 'lead set on this step in the workflow' });
    // The record says why the step's lead was passed over.
    expect(implementation(rt, item.id).selection.stepLeadSkipped).toEqual({ agentId: orion.id, reason: 'inactive' });
  });

  it('records that the step’s lead no longer exists', async () => {
    const { rt, backend, project } = await setup(cooperative());
    // A lead deleted after the workflow was saved: validation would refuse to save it now.
    const small = rt.workflows.get('small');
    rt.db.prepare("UPDATE workflows SET steps = ? WHERE key = 'small'").run(JSON.stringify(small.steps.map((s) => (s.type === 'implementation' ? { ...s, lead: 'ghost' } : s))));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(leadCalls(backend, 'implementation').length).toBeGreaterThan(0);
    expect(implementation(rt, item.id).selection.stepLeadSkipped).toEqual({ agentId: 'ghost', reason: 'missing' });
  });

  it('lets the item’s preferred and manual allocation win over the step’s lead', async () => {
    const { rt, backend, project, leo, nova, orion } = await setup(cooperative());
    editSteps(rt, { implementation: { lead: orion.id } });
    const manual = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Manual', acceptance: ['a'] }, 'u');
    rt.workItems.update(manual.id, { allocation: { mode: 'manual', leadAgentId: leo.id } }, 'u');
    const preferred = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Preferred', acceptance: ['a'] }, 'u');
    rt.workItems.update(preferred.id, { allocation: { mode: 'preferred', leadAgentId: nova.id } }, 'u');
    // Both at once: a run that finishes would otherwise pull the other one from the Backlog.
    for (const item of [manual, preferred]) await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(implementation(rt, manual.id)).toMatchObject({ leadAgentId: leo.id, selection: { lead: { reason: 'lead chosen for this work item' } } });
    expect(implementation(rt, preferred.id)).toMatchObject({ leadAgentId: nova.id, selection: { lead: { reason: 'preferred lead for this work item' } } });
    // Orion never led the implementation of either.
    expect(leadCalls(backend, 'implementation').map((c) => c.agent.name)).not.toContain('Orion');
  });

  it('does not turn to the step’s lead when the item’s own lead is not available', async () => {
    const { rt, backend, project, leo, nova, orion } = await setup(cooperative());
    editSteps(rt, { implementation: { lead: orion.id } });
    const preferred = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Preferred', acceptance: ['a'] }, 'u');
    rt.workItems.update(preferred.id, { allocation: { mode: 'preferred', leadAgentId: nova.id } }, 'u');
    const manual = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Manual', acceptance: ['a'] }, 'u');
    rt.workItems.update(manual.id, { allocation: { mode: 'manual', leadAgentId: nova.id } }, 'u');
    rt.agents.update(nova.id, { active: false }, 'u');
    for (const item of [preferred, manual]) await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // Preferred goes on by the rules; Manual waits for the chosen lead. Neither takes Orion.
    expect(implementation(rt, preferred.id).leadAgentId).toBe(leo.id);
    expect(rt.orchestrator.latestRun(manual.id)).toMatchObject({ state: 'blocked', blockedReason: expect.stringContaining('The lead chosen for this work item (Nova) is not available') });
    expect(leadCalls(backend, 'implementation').map((c) => c.agent.name)).not.toContain('Orion');
  });

  it('does not prefer the step’s lead when its provider is near its quota', async () => {
    const { rt, backend, project, orion } = await setup(cooperative());
    editSteps(rt, { implementation: { lead: orion.id } });
    // Claude Code at 85% of its window: past the soft limit, short of the hold.
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 85, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    expect(rt.monitor.softLimited('claude-code')).toBe(true);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // The rules weigh the quota: Orion is not preferred, and the record does not claim the step set the lead.
    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).not.toBe(orion.id);
    expect(leadCalls(backend, 'implementation')[0]!.agent.name).not.toBe('Orion');
    expect(attempt.selection.lead).not.toMatchObject({ reason: 'lead set on this step in the workflow' });
    expect(attempt.selection.stepLeadSkipped).toEqual({ agentId: orion.id, reason: 'near quota' });
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('spares a CLI near its quota for the writing run only, so a review stays on its reviewer’s own CLI', async () => {
    const { rt, backend, project, leo, maya } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Lead developer', provider: 'codex', fallbackEngines: [{ provider: 'antigravity', model: null, effort: null }] },
        { name: 'Maya', role: 'Code reviewer', provider: 'claude-code', fallbackEngines: [{ provider: 'antigravity', model: null, effort: null }] },
        { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
        { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
      ],
    });
    // Codex and Claude Code past the soft limit, short of the hold, as in coffee run 16; Antigravity has headroom.
    const week = new Date(Date.now() + 5 * 86_400_000).toISOString();
    rt.monitor.recordQuota([
      { provider: 'codex', window: 'primary (10080 min)', usedPercent: 89, resetsAt: week, source: 'test', observedAt: new Date().toISOString() },
      { provider: 'claude-code', window: 'seven_day', usedPercent: 90, resetsAt: week, source: 'test', observedAt: new Date().toISOString() },
    ], null);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    // Maya holds the review seat, as Permit held run 16's.
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [maya.id] } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // The long writing run moves to the CLI with headroom; a short read-only review keeps its seat's CLI,
    // which run 16 lost: a reviewer's runs moved to Gemini and gave no verdict.
    expect(leadCalls(backend, 'implementation').map((c) => c.agent.provider)).toEqual(['antigravity']);
    const reviews = reviewerCalls(backend).filter((c) => c.agent.name === 'Maya');
    expect(reviews.length).toBeGreaterThan(0);
    expect(new Set(reviews.map((c) => c.agent.provider))).toEqual(new Set(['claude-code']));
  });

  it('records a step’s lead passed over while its provider is held', async () => {
    const { rt, project, orion, leo } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Lead developer', provider: 'codex' },
        { name: 'Maya', role: 'Code reviewer', provider: 'antigravity' },
        { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
        // A fallback engine on the same CLI only: Orion cannot fall back to another CLI.
        { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code', fallbackEngines: [{ provider: 'claude-code', model: 'sonnet', effort: null }] },
      ],
    });
    editSteps(rt, { implementation: { lead: orion.id } });
    // Claude Code past its window: held, so no agent of it is available.
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    expect(rt.monitor.isAvailable('claude-code')).toBe(false);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.selection.stepLeadSkipped).toEqual({ agentId: orion.id, reason: 'unavailable' });
  });

  it('does not call a lead the rules picked again the step’s own', async () => {
    const { rt, project, leo } = await setup(cooperative());
    // Leo is the rules' pick by role kind even with Claude Code near its quota (Maya and Nova have no matching kind).
    editSteps(rt, { implementation: { lead: leo.id } });
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 85, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), source: 'test', observedAt: new Date().toISOString() }], null);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.selection.lead).not.toMatchObject({ reason: 'lead set on this step in the workflow' });
    // The step's lead did lead, so nothing was passed over.
    expect(attempt.selection).not.toHaveProperty('stepLeadSkipped');
  });

  it('uses chosen reviewers and drops one on the lead’s provider', async () => {
    const { rt, backend, project, leo, maya, nova, orion } = await setup(cooperative());
    // The lead stays on Auto: a step that names both a lead and a reviewer of its provider cannot be saved.
    editSteps(rt, { implementation: { reviewerIds: [orion.id, maya.id], reviewerCount: 2 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    // The rules picked Leo, so Orion (also Claude Code) is dropped; Maya is kept and Nova fills up.
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.reviewerAgentIds).toEqual([maya.id, nova.id]);
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name).sort()).toEqual(['Maya', 'Nova']);
    expect(attempt.selection.droppedReviewers).toEqual([{ agentId: orion.id, reason: 'same provider as the lead picked for this attempt' }]);
    expect(attempt.selection.reviewers).toEqual([
      { agentId: maya.id, provider: 'codex', reason: 'reviewer set on this step in the workflow' },
      { agentId: nova.id, provider: 'antigravity', reason: 'different provider than the lead' },
    ]);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps a dropped reviewer out of the fill for that attempt', async () => {
    const { rt, backend, project, leo, maya, orion } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
        { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
        { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
      ],
    });
    editSteps(rt, { implementation: { reviewerIds: [orion.id, maya.id], reviewerCount: 2 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // Leo leads, so Orion is dropped. Nobody else is left to fill the second place, and Orion does not come back through it.
    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.selection.droppedReviewers).toEqual([{ agentId: orion.id, reason: 'same provider as the lead picked for this attempt' }]);
    expect(attempt.reviewerAgentIds).toEqual([maya.id]);
    expect(attempt.selection.reviewers).toEqual([{ agentId: maya.id, provider: 'codex', reason: 'reviewer set on this step in the workflow' }]);
    expect(attempt.selection).toMatchObject({ requiredReviewers: 2, independentProviders: 1 });
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Maya']);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('still falls back to another agent on the lead’s provider when the rules find nobody else', async () => {
    const { rt, project, leo, maya, orion, byName } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
        { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
        { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
        { name: 'Zed', role: 'Engineer', provider: 'claude-code' },
      ],
    });
    editSteps(rt, { implementation: { reviewerIds: [orion.id, maya.id], reviewerCount: 2 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.selection.droppedReviewers).toEqual([{ agentId: orion.id, reason: 'same provider as the lead picked for this attempt' }]);
    expect(attempt.reviewerAgentIds).toEqual([maya.id, byName('Zed').id]);
    expect(attempt.selection.reviewers).toEqual([
      { agentId: maya.id, provider: 'codex', reason: 'reviewer set on this step in the workflow' },
      { agentId: byName('Zed').id, provider: 'claude-code', reason: 'same provider as the lead (no other available)' },
    ]);
  });

  it('puts a chosen reviewer ahead of the rules and leaves nothing dropped', async () => {
    const { rt, backend, project, maya } = await setup(cooperative());
    // The rules would pick Nova for the one place: a QA reviewer ranks above a code reviewer.
    editSteps(rt, { implementation: { reviewerIds: [maya.id], reviewerCount: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Maya']);
    expect(attempt.selection.reviewers).toEqual([{ agentId: maya.id, provider: 'codex', reason: 'reviewer set on this step in the workflow' }]);
    expect(attempt.selection).not.toHaveProperty('droppedReviewers');
  });

  it('lets a general role lead before a specialized one when the roles match alike, whatever the general role adds', async () => {
    const team: Member[] = [
      { name: 'Ada', role: 'Laravel developer, backend developer, reviewer', provider: 'codex' },
      { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
      { name: 'Maya', role: 'Developer, architect, reviewer', provider: 'antigravity' },
    ];
    const { rt, project, leo } = await setup(cooperative(), { team });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();
    // Ada comes first by name but is a Laravel developer; "Backend developer" is as general as "Developer", and Leo comes first by name.
    expect(implementation(rt, item.id).leadAgentId).toBe(leo.id);
  });

  it('fills the places the step left open with the reviewing roles first', async () => {
    const { rt, project, leo, maya, nova } = await setup(cooperative(), {
      team: [
        { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
        { name: 'Maya', role: 'Mobile developer, developer', provider: 'codex' },
        { name: 'Ada', role: 'Game performance and platform engineer', provider: 'antigravity' },
        { name: 'Nova', role: 'Tester, reviewer, researcher', provider: 'antigravity' },
      ],
    });
    // By name the fill would take Ada; the reviewer of the same provider goes first.
    editSteps(rt, { implementation: { reviewerIds: [maya.id], reviewerCount: 2 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.reviewerAgentIds).toEqual([maya.id, nova.id]);
    expect(attempt.selection.reviewers).toEqual([
      { agentId: maya.id, provider: 'codex', reason: 'reviewer set on this step in the workflow' },
      { agentId: nova.id, provider: 'antigravity', reason: 'different provider than the lead' },
    ]);
  });

  it('skips a chosen reviewer that is not available and lets the rules fill the place', async () => {
    const { rt, project, maya, nova } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerIds: [maya.id], reviewerCount: 1 } });
    rt.agents.update(maya.id, { active: false }, 'u');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.reviewerAgentIds).toEqual([nova.id]);
    expect(attempt.selection.reviewers).toEqual([{ agentId: nova.id, provider: 'antigravity', reason: 'different provider than the lead' }]);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps the item’s own reviewers in manual allocation', async () => {
    const { rt, backend, project, leo, maya, nova } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerIds: [maya.id], reviewerCount: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id, reviewerAgentIds: [nova.id] } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Nova']);
    expect(implementation(rt, item.id).selection.reviewers).toEqual([{ agentId: nova.id, provider: 'antigravity', reason: 'reviewer chosen for this work item' }]);
  });

  it('leaves a manual item that chose no reviewers to the rules, not to the step’s', async () => {
    const { rt, backend, project, leo, maya, nova } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerIds: [maya.id], reviewerCount: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: leo.id } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    // The rules put the reviewing kinds first: Nova, a tester and reviewer, before Maya, whom the step named.
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Nova']);
    expect(implementation(rt, item.id).selection.reviewers).toEqual([{ agentId: nova.id, provider: 'antigravity', reason: 'different provider than the lead' }]);
  });

  it('uses the step’s revision rounds', async () => {
    let revision = 0;
    const { rt, backend, project } = await setup(cooperative({
      reviewer: () => ({ answer: MAJOR() }),
      lead: req => {
        // Keep making changes so this tests the round limit, not the no-progress guard.
        writeFileSync(join(req.cwd, 'implementation.txt'), `revision ${++revision}\n`);
        return { answer: 'Revised implementation' };
      },
    }));
    editSteps(rt, { implementation: { revisionRounds: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain('after 1 revision rounds');
    expect(run.blockedDetail).toMatchObject({ code: 'review_rounds', phase: 'implementation', rounds: 1 });
    // The lead's first try, the alternative lead's try and its one revision. The Board default of 3 would make it five.
    expect(leadCalls(backend, 'implementation')).toHaveLength(3);
  });

  it('lets the item’s review rounds win over the step’s', async () => {
    let revision = 0;
    const { rt, backend, project } = await setup(cooperative({
      reviewer: () => ({ answer: MAJOR() }),
      lead: req => {
        // Keep making changes so this tests the round limit, not the no-progress guard.
        writeFileSync(join(req.cwd, 'implementation.txt'), `revision ${++revision}\n`);
        return { answer: 'Revised implementation' };
      },
    }));
    editSteps(rt, { implementation: { revisionRounds: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x', runPolicy: { reviewRounds: 2 } }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedReason).toContain('after 2 revision rounds');
    expect(leadCalls(backend, 'implementation')).toHaveLength(4);
  });
});

describe('The second seat beside an alternative lead (Best-of-2)', () => {
  /** A lead that keeps changing its file and a reviewer that keeps finding fault: the round limit, not the no-progress guard. */
  const neverGoodEnough = (): ScriptFn => {
    let revision = 0;
    return cooperative({
      reviewer: () => ({ answer: MAJOR() }),
      lead: (req) => {
        writeFileSync(join(req.cwd, 'price-list.txt'), `proof ${++revision}\n`);
        return { answer: 'Revised proof' };
      },
    });
  };

  it('hands off a stalled step without racing a second build', async () => {
    // Three who can lead, each on a CLI of their own, and a checker.
    const { rt, backend, project } = await setup(neverGoodEnough(), { arena: true, team: [
      { name: 'Ada', role: 'Backend developer, developer', provider: 'claude-code' },
      { name: 'Bo', role: 'Backend developer, developer', provider: 'codex' },
      { name: 'Dee', role: 'Backend developer, developer', provider: 'antigravity' },
      { name: 'Cy', role: 'Tester, reviewer, researcher', provider: 'claude-code' },
    ] });
    editSteps(rt, { implementation: { revisionRounds: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Typeset the price list' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'review_rounds', phase: 'implementation' });
    const first = rt.agents.get(implementation(rt, item.id).leadAgentId!);
    // Whoever led the first round was replaced, and does not come back beside the replacement.
    expect(leadCalls(backend, 'implementation').filter((c) => c.agent.id === first.id)).toHaveLength(1);
    expect(challengerCalls(backend)).toEqual([]);
    expect(leadCalls(backend, 'implementation')).toHaveLength(3);
  });

  it('stays empty when the only other lead is the one just replaced', async () => {
    // A print shop's desk of three: the two who can lead sit on different CLIs, the checker shares the second one's.
    const { rt, backend, project } = await setup(neverGoodEnough(), { arena: true, team: [
      { name: 'Ada', role: 'Backend developer, developer', provider: 'claude-code' },
      { name: 'Bo', role: 'Backend developer, developer', provider: 'codex' },
      { name: 'Cy', role: 'Tester, reviewer, researcher', provider: 'codex' },
    ] });
    editSteps(rt, { implementation: { revisionRounds: 1 } });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Typeset the price list' }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.blockedDetail).toMatchObject({ code: 'review_rounds', phase: 'implementation' });
    expect(challengerCalls(backend)).toEqual([]);
    // Ada's round, then her replacement's try and its one revision.
    expect(leadCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Ada', 'Bo', 'Bo']);
  });
});

describe('a reviewer that never objects', () => {
  /** Eight finished flawed implementation rounds of the project: Nova raised the finding on Antigravity, Maya approved on Codex. */
  const quietMaya = (rt: Runtime, projectId: string, maya: Agent, nova: Agent) => {
    // A finished item of its own, so the rounds are history and nothing the orchestrator picks up.
    rt.db.prepare("INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES ('past', ?, 'subtask', 'Earlier work', 'medium', 'done', ?, ?)").run(projectId, '2026-11-10T03:00:00.000Z', '2026-11-10T03:00:00.000Z');
    for (let n = 1; n <= 8; n++) {
      seedReviewRound(rt.db, {
        projectId, workItemId: 'past', key: `past-${n}`, phase: 'implementation', at: `2026-11-10T03:0${n}:00.000Z`,
        caught: [{ agentId: nova.id, provider: 'antigravity' }], missed: [{ agentId: maya.id, provider: 'codex' }],
      });
    }
  };

  it('is left out of a normal item on the step type\'s own seat count, and the selection says why', async () => {
    const { rt, backend, project, leo, maya, nova } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerCount: undefined } });
    quietMaya(rt, project.id, maya, nova);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect(attempt.leadAgentId).toBe(leo.id);
    expect(attempt.reviewerAgentIds).toEqual([nova.id]);
    expect(attempt.selection.droppedReviewers).toEqual([{ agentId: maya.id, reason: 'caught 0 of 8 flawed rounds on codex' }]);
    expect(attempt.selection).toMatchObject({ weight: 'normal', requiredReviewers: 1 });
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name)).toEqual(['Nova']);
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('keeps its seat when somebody set the step\'s seat count', async () => {
    const { rt, backend, project, maya, nova } = await setup(cooperative());
    editSteps(rt, { implementation: { reviewerCount: 2 } });
    quietMaya(rt, project.id, maya, nova);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check', acceptance: ['GET /health returns 200'] }, 'u');
    await rt.orchestrator.start(item.id, 'u');
    await rt.orchestrator.waitForIdle();

    const attempt = implementation(rt, item.id);
    expect([...attempt.reviewerAgentIds].sort()).toEqual([maya.id, nova.id].sort());
    expect(attempt.selection).not.toHaveProperty('droppedReviewers');
    expect(attempt.selection).toMatchObject({ requiredReviewers: 2 });
    expect(reviewerCalls(backend, 'implementation').map((c) => c.agent.name).sort()).toEqual(['Maya', 'Nova']);
  });
});
