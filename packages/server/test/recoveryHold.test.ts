import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { externalEffectPossible, uncertaintyNeedsPerson } from '../src/workflow/recoveryHold.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { MAX_CONTINUATIONS, continuationNote, continuesInSession, stoppedEarly } from '../src/workflow/recoveryHold.ts';

describe('uncertaintyNeedsPerson', () => {
  it('is false without an open flag, or when the interrupted executions were all local-only', () => {
    expect(uncertaintyNeedsPerson({})).toBe(false);
    expect(uncertaintyNeedsPerson({ recoveryRequired: true, recoveryAccepted: { by: 'x', at: 't' }, interruptedExecutionIds: [] })).toBe(false);
    expect(uncertaintyNeedsPerson({ recoveryRequired: true, interruptedExecutionIds: ['e1'], localOnlyExecutions: ['e1'] })).toBe(false);
  });

  it('is true for an open flag whose executions are unknown or had external tools', () => {
    expect(uncertaintyNeedsPerson({ recoveryRequired: true })).toBe(true);
    expect(uncertaintyNeedsPerson({ recoveryRequired: true, interruptedExecutionIds: ['e1'], externalToolExecutions: ['e1'] })).toBe(true);
  });
});

describe('externalEffectPossible', () => {
  it('is false when every interrupted execution ran without external tools', () => {
    expect(externalEffectPossible({ localOnlyExecutions: ['e1', 'e2'] }, ['e1', 'e2'])).toBe(false);
  });

  it('is true for an execution without the marker, an external one, or none at all', () => {
    expect(externalEffectPossible({ localOnlyExecutions: ['e1'] }, ['e1', 'e2'])).toBe(true);
    expect(externalEffectPossible({ externalToolExecutions: ['e1'] }, ['e1'])).toBe(true);
    expect(externalEffectPossible({ localOnlyExecutions: ['e1'] }, [])).toBe(true);
  });
});

describe('hasOpenUncertainty', () => {
  const runtimes: Runtime[] = [];
  afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); vi.restoreAllMocks(); });

  it('recovers a missing interrupted log when its retained session becomes readable', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: () => ({ ok: false, processStarted: true, errorClass: 'unknown', log: '' }) });
    const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
    vi.spyOn(rt.mcp, 'forRun').mockResolvedValue({ servers: [], nativeToolsUncertain: true } as never);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const agent = rt.agents.create({ name: 'Compiler', role: 'Build engineer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Compile assets', preferredLeadAgentId: agent.id }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
    const first = rt.orchestrator.interruptedLogs(run.id);
    expect(first.length).toBeGreaterThan(0);
    const priorBinding = rt.orchestrator.recoveryReference(item.id)!;
    const reader = vi.spyOn(rt.orchestrator as never as { sessionLogOf: () => unknown }, 'sessionLogOf').mockReturnValue({
      text: 'Tool calls of the retained session: view_file: assets.json', whole: true, open: [], serverCallOpen: false,
    });
    try {
      rt.orchestrator.recover();
      expect(rt.orchestrator.recoveryReferenceCurrent(priorBinding)).toBe(false);
      const restored = rt.orchestrator.interruptedLogs(run.id);
      expect(restored.every(entry => entry.whole && entry.log.includes('assets.json'))).toBe(true);
      // Evidence availability is not approval to repeat a write: the model must still reconcile it.
      expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
      expect(rt.orchestrator.hasOpenUncertainty(run.id)).toBe(true);
      reader.mockClear();
      expect(rt.orchestrator.interruptedLogs(run.id)).toEqual(restored);
      expect(reader).not.toHaveBeenCalled();
    } finally { reader.mockRestore(); }
  });

  it('ignores an uncertain flag on an attempt that a later reviewed attempt superseded', async () => {
    const dir = scratchDir();
    let rounds = 0;
    const backend = new ScriptedBackend({ script: (req) => {
      if (req.role === 'reviewer') {
        rounds += 1;
        return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'Not yet', verified: [], findings: [
          { severity: 'major', location: 'saved.txt:1', evidence: 'The file is empty', fix: 'Write the data', ...(rounds > 1 ? { repeats: 'F1' } : {}) },
        ] }) };
      }
      writeFileSync(join(req.cwd, 'saved.txt'), `round ${rounds}\n`);
      return { answer: 'Saved.' };
    } });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const lead = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
    rt.agents.create({ name: 'Verifier', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Save data', description: 'Save durable data in saved.txt',
      acceptance: ['The saved file contains durable data'], acceptanceChecks: [[{ kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
    const verifier = rt.agents.list().find((agent) => agent.name === 'Verifier')!;
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [verifier.id] } }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    // The final verification the reviewer did not give blocks under its own code since c68a8a68 (blockReasons.ts).
    expect(rt.orchestrator.getRun(run.id).blockedDetail).toMatchObject({ code: 'dynamic_reviews_missing' });
    // The person sends it back once: attempt 2 is reviewed (rejected again) and the run blocks on it.
    rt.orchestrator.resume(item.id, 'user', 'Write the data.');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    const attempts = rt.orchestrator.attempts(run.id);
    expect(attempts.length).toBeGreaterThan(1);
    expect(rt.orchestrator.reviews(attempts.at(-1)!.id)).toHaveLength(1);
    const flag = (id: string) => rt.db.prepare("UPDATE phase_attempts SET selection = json_set(selection, '$.recoveryRequired', json('true')) WHERE id = ?").run(id);
    flag(attempts[0]!.id);
    expect(rt.orchestrator.hasOpenUncertainty(run.id)).toBe(false);
    expect(rt.orchestrator.mayContinueAutomatically(item.id, 'recover')).toBe(true);
    // The same flag on the current attempt still holds.
    flag(attempts.at(-1)!.id);
    expect(rt.orchestrator.hasOpenUncertainty(run.id)).toBe(true);
  });

  it('leaves a check that was cut off again after its reconciliation open, instead of holding the run for a person once more', async () => {
    const dir = scratchDir();
    const backend = new ScriptedBackend({ script: (req) => {
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'Not yet', verified: [], findings: [{ severity: 'major', location: 'ledger.csv:1', evidence: 'The totals row is missing', fix: 'Add it' }] }) };
      writeFileSync(join(req.cwd, 'ledger.csv'), 'a,b\n');
      return { answer: 'Exported.' };
    } });
    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const lead = rt.agents.create({ name: 'Builder', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
    const verifier = rt.agents.create({ name: 'Verifier', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Export the ledger', description: 'Export the ledger to ledger.csv',
      acceptance: ['The export has a totals row'], acceptanceChecks: [[{ kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
    rt.workItems.update(item.id, { allocation: { mode: 'manual', leadAgentId: lead.id, reviewerAgentIds: [verifier.id] } }, 'test');
    const run = await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    rt.orchestrator.resume(item.id, 'user', 'Add the totals row.');
    await rt.orchestrator.waitForIdle();
    const attempts = rt.orchestrator.attempts(run.id);
    expect(rt.orchestrator.getRun(run.id).state).toBe('blocked');
    expect(attempts.length).toBeGreaterThan(1);
    // The host held the step: its check was cut off while no agent execution ran.
    const select = (id: string, patch: Record<string, unknown>) => rt.db.prepare('UPDATE phase_attempts SET selection = json_patch(selection, ?) WHERE id = ?').run(JSON.stringify(patch), id);
    select(attempts.at(-1)!.id, { recoveryRequired: true, interruptedExecutionIds: [] });
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify({ code: 'recovery_required', phase: attempts.at(-1)!.phase, executions: [] }), run.id);
    // The first time is an outcome nobody knows: it stays held.
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(false);
    // The lead reconciled the step once before and it was cut off again: a check that does not finish.
    select(attempts[0]!.id, { recoveryRequired: true, recoveryAccepted: { by: 'Builder', at: new Date().toISOString(), reason: 'checks_reconciled' } });
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(true);
    // An agent execution that was running may have reached outside: that stays the person's.
    select(attempts.at(-1)!.id, { interruptedExecutionIds: ['unknown-execution'] });
    expect(rt.orchestrator.mayLeaveOpen(item.id)).toBe(false);
    select(attempts.at(-1)!.id, { interruptedExecutionIds: [] });

    expect(rt.orchestrator.continueWithOpenPoints(item.id, 'Builder')).toMatchObject({ gate: 'obstacle' });
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.hasOpenUncertainty(run.id)).toBe(false);
    expect(rt.orchestrator.getRun(run.id)).toMatchObject({ state: 'completed', openPoints: expect.arrayContaining([expect.objectContaining({ gate: 'obstacle' })]) });
    expect(rt.workItems.get(item.id).state).toBe('done');
  });
});

describe('a run the runtime stopped under', () => {
  const known = { state: 'interrupted', read: true, sessionId: 's1', serverCallOpen: false };

  it('goes on by itself when every cut-off execution left a session the agent can go on in', () => {
    expect(continuesInSession([known], 0)).toBe(true);
    // Shut down while it worked: the CLI was cancelled by the runtime, not by a person.
    expect(continuesInSession([known, { ...known, state: 'cancelled', sessionId: 's2' }], 0)).toBe(true);
  });

  it('stays held when what it did outside this machine is not known', () => {
    expect(continuesInSession([], 0)).toBe(false);
    expect(continuesInSession([{ ...known, serverCallOpen: true }], 0)).toBe(false);
    expect(continuesInSession([{ state: 'interrupted' }], 0)).toBe(false);
    // One of several whose session file was not found holds them all.
    expect(continuesInSession([known, { state: 'interrupted', read: false }], 0)).toBe(false);
  });

  it('goes on in a fresh run with the note when its session was read but cannot be resumed (agy, 2026-12-09)', () => {
    expect(continuesInSession([{ state: 'interrupted', read: true, sessionId: null, serverCallOpen: false }], 0)).toBe(true);
    expect(continuesInSession([{ state: 'interrupted', read: true, sessionId: null, serverCallOpen: true }], 0)).toBe(false);
  });

  it('stays held when its CLI failed by itself: going on would run into the same failure', () => {
    expect(continuesInSession([{ ...known, state: 'failed' }], 0)).toBe(false);
  });

  it('is held once it was cut off more often than a restart explains', () => {
    expect(continuesInSession([known], MAX_CONTINUATIONS - 1)).toBe(true);
    expect(continuesInSession([known], MAX_CONTINUATIONS)).toBe(false);
  });

  it('tells the agent which calls it has to check before repeating them', () => {
    const note = continuationNote(['Bash: npm run deploy'], true);
    expect(note).toContain('Bash: npm run deploy');
    expect(note).toContain('same session');
    expect(continuationNote([], false)).toContain('git status');
    // Stopped for what it did itself: it hears that, not that its work had no part in it.
    const looped = continuationNote([], true, stoppedEarly({ looped: { calls: 10, tool: 'view_page' } }));
    expect(looped).toContain('view_page');
    expect(looped).not.toContain('did not cause it');
    expect(note).toContain('did not cause it');
  });
});
