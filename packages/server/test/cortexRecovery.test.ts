import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const active: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of active.splice(0)) { await rt.chat.idle(); rt.close(); cleanup(dir); }
});

const reject = JSON.stringify({ verdict: 'changes_requested', summary: 'Totals are off', findings: [{ severity: 'major', location: 'ledger.ts:1', evidence: 'The totals skip refunds', fix: 'Add refunds' }] });

/** A board item of a project with no project lead whose run blocked on its review rounds: a technical block. */
async function blockedBoardItem() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async (req) => {
    if (req.role === 'reviewer') return { answer: reject };
    if (req.mode === 'workspace_write') { writeFileSync(join(req.cwd, 'ledger.ts'), 'export const total = 1;\n'); return { answer: 'Changed the ledger.' }; }
    return { answer: 'Looked at it.' };
  } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  active.push({ rt, dir });
  (rt as unknown as { __backend: ScriptedBackend }).__backend = backend;
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ledger' }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Refunds in the totals', acceptance: ['Totals include refunds'], runPolicy: { reviewRounds: 1 } }, 'person');
  await rt.orchestrator.start(item.id, 'person');
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
  return { rt, project, item };
}

describe('Cortex takes a technical block when the project has no lead', () => {
  it('binds a blocked board run of a project without a lead to a Hub task Cortex speaks for', async () => {
    const { rt, item } = await blockedBoardItem();
    rt.chat.recover(); await rt.chat.supervise();
    const task = rt.chat.tasks.forWorkItem(item.id);
    expect(task).toBeTruthy();
    expect(task!.speakerAgentId).toBeNull();
    await rt.chat.idle();
    // Cortex diagnoses the block and decides how the work goes on, as a project lead does.
    const asked = (rt as unknown as { __backend: ScriptedBackend }).__backend.calls.filter((call) => call.phase === 'chat' && /is stuck:|Now decide how the stuck work item/.test(call.prompt));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((call) => call.agent.system !== null)).toBe(true);
  });

  it('leaves it with the person once they removed the project\'s lead', async () => {
    const { rt, project, item } = await blockedBoardItem();
    const leo = rt.agents.list().find((agent) => agent.name === 'Leo')!;
    const set = rt.projectLead.update(project.id, { agentId: leo.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person').policy;
    rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: set.revision }, 'person');
    rt.chat.recover(); await rt.chat.supervise();
    expect(rt.chat.tasks.forWorkItem(item.id)).toBeFalsy();
  });
});
