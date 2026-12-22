/**
 * A person pauses one project from its card: its running work stops, nothing new starts in it,
 * and resuming continues exactly the runs the pause stopped, then fills the free slots again.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { DomainError } from '../src/errors.ts';
import { projectOverview } from '../src/projectOverview.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const script: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}-${Math.random()}.txt`), 'x\n');
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase} document\n\nContent.` };
};

let dir: string | undefined;
let rt: Runtime | undefined;
afterEach(() => {
  rt?.close(); rt = undefined;
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script, delayMs: 150 });
  rt = makeRuntime(dir, {}, { backend });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  for (const a of [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
  ] as const) rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  rt.orchestrator.recover();
  return { rt, project };
}

/** Waits up to 10 s, well within the 20 s test limit: two runs finishing on a loaded machine outlast 2 s. */
async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

describe('project pause', () => {
  it('stops running work, starts nothing new, and resumes what it stopped', async () => {
    const { rt, project } = await setup();
    const running = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Running work' }, 'gabor');
    await rt.orchestrator.start(running.id, 'gabor');
    await until(() => projectOverview(rt).find((p) => p.id === project.id)!.runningAgentIds.length > 0);

    rt.orchestrator.pauseProject(project.id, 'gabor');
    expect(rt.orchestrator.latestRun(running.id)!.state).toBe('paused');
    expect(projectOverview(rt).find((p) => p.id === project.id)).toMatchObject({ paused: true });
    // A settings save from an older copy neither lifts nor rewrites the pause.
    rt.projects.update(project.id, { settings: { ...rt.projects.get(project.id).settings, pause: null } }, 'gabor');
    expect(projectOverview(rt).find((p) => p.id === project.id)).toMatchObject({ paused: true });

    const queued = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Queued work' }, 'gabor');
    rt.workItems.transition(queued.id, 'ready', { actor: 'gabor' });
    rt.orchestrator.fillSlots(project.id);
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(queued.id)).toBeFalsy();
    await expect(rt.orchestrator.start(queued.id, 'gabor')).rejects.toThrow(DomainError);
    expect(() => rt.orchestrator.resume(running.id, 'gabor')).toThrow(DomainError);

    rt.orchestrator.resumeProject(project.id, 'gabor');
    expect(projectOverview(rt).find((p) => p.id === project.id)).toMatchObject({ paused: false });
    await until(() => rt.orchestrator.latestRun(running.id)?.state === 'completed'
      && rt.orchestrator.latestRun(queued.id)?.state === 'completed');
  });

  it('keeps a run the person paused on its own paused after the project resumes', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Held by hand' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    rt.orchestrator.pause(item.id, 'gabor');
    rt.orchestrator.pauseProject(project.id, 'gabor');
    rt.orchestrator.resumeProject(project.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('paused');
  });
});
