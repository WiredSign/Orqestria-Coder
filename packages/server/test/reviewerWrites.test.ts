/**
 * A verifying reviewer of a code change works in the task's own folder with write access, as a colleague at the
 * same desk: it may run and write tests and fix a small defect. Its change is committed on its own and goes back to
 * the lead for one round that does not count against the review rounds; it is never approved by its author alone (owner, 2026-11-06).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => { for (const { rt, dir } of runtimes.splice(0)) { rt.close(); cleanup(dir); } });
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'Ran the checks; fixed a typo in notes.txt.', findings: [] });

async function setup(script: ScriptFn) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push({ rt, dir });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
  rt.agents.create({ name: 'Maya', role: 'Tester, reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] } as never, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes' }, 't');
  return { rt, backend, item };
}

describe('a reviewer that may write', () => {
  it('runs with write access in the task folder and is told so', async () => {
    const { rt, backend, item } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, 'notes.txt'), 'hello\n');
      return { answer: 'done' };
    });
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const review = backend.calls.find((c) => c.role === 'reviewer' && c.phase === 'implementation')!;
    expect(review.mode).toBe('workspace_write');
    expect(review.prompt).toContain('You work in the task\'s own folder with write access');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('commits a reviewer\'s fix on its own and gives it to the lead for one free round', async () => {
    let fixed = false;
    const { rt, backend, item } = await setup(async (req) => {
      if (req.role === 'reviewer') {
        if (!fixed && req.phase === 'implementation') { fixed = true; writeFileSync(join(req.cwd, 'notes.txt'), 'hello, fixed\n'); }
        return { answer: APPROVE };
      }
      if (req.mode === 'workspace_write' && !existsSync(join(req.cwd, 'notes.txt'))) writeFileSync(join(req.cwd, 'notes.txt'), 'helo\n');
      return { answer: 'done' };
    });
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const leads = backend.calls.filter((c) => c.role === 'lead' && c.phase === 'implementation' && c.mode === 'workspace_write');
    expect(leads).toHaveLength(2);
    expect(leads[1]!.prompt).toContain('The reviewers changed the work');
    const run = rt.orchestrator.latestRun(item.id)!;
    const worktree = rt.worktrees.forWorkItem(item.id)!;
    const log = execFileSync('git', ['log', '--format=%s', '-n', '5'], { cwd: worktree.path, encoding: 'utf8' });
    expect(log).toContain('Review changes');
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(run.blockedDetail).toBeNull();
  });
});
