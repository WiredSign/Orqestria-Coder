import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { discardSetAsideLeftovers } from '../src/roadmap/discardLeftovers.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  return { answer: `${req.phase} done` };
};

async function leftover() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Menu page' }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  const wt = rt.worktrees.forWorkItem(item.id)!;
  writeFileSync(join(wt.path, 'draft.css'), 'body { color: red }\n');
  await git(wt.path, ['rm', '-q', 'README.md']);
  return { rt, project, item, wt, repo };
}

const seenOf = async (rt: Runtime, projectId: string, scope: string) =>
  (await rt.git.changes(projectId)).find((c) => c.scope === scope)!.files;

describe('discarding what a task left uncommitted', () => {
  it('marks the leftovers of a task that ended, discards them and keeps a copy under a ref', async () => {
    const { rt, project, item, wt, repo } = await leftover();
    expect(await rt.git.changes(project.id)).toMatchObject([{ scope: wt.id, forgotten: true, taskEnded: true }]);

    const result = await rt.git.discard(project.id, { scope: wt.id, seen: await seenOf(rt, project.id, wt.id) }, 'user');

    expect(await rt.git.changes(project.id)).toEqual([]);
    expect(existsSync(join(wt.path, 'draft.css'))).toBe(false);
    expect(existsSync(join(wt.path, 'README.md'))).toBe(true);
    expect(result.ref).toBe(`refs/orqestria/discarded/${item.id}`);
    expect(await gitText(repo, ['show', `${result.ref}^3:draft.css`])).toBe('body { color: red }');
    expect(rt.events.projectHistory(project.id, 'git.discarded'))
      .toMatchObject([{ actor: 'user', payload: { scope: wt.id, workItemId: item.id, ref: result.ref, files: 2 } }]);
  });

  it('discards nothing when the folder changed since the person looked, or in the project folder', async () => {
    const { rt, project, wt, repo } = await leftover();
    const seen = await seenOf(rt, project.id, wt.id);
    writeFileSync(join(wt.path, 'later.txt'), 'came after\n');
    await expect(rt.git.discard(project.id, { scope: wt.id, seen }, 'user')).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(join(wt.path, 'draft.css'))).toBe(true);

    writeFileSync(join(repo, 'mine.txt'), 'the person\'s own\n');
    await expect(rt.git.discard(project.id, { scope: 'checkout', seen: [{ status: '??', path: 'mine.txt' }] }, 'user')).rejects.toMatchObject({ code: 'validation_error' });
    expect(existsSync(join(repo, 'mine.txt'))).toBe(true);
  });

  it('puts away only the leftovers the lead named, of tasks that ended', async () => {
    const { rt, project, item, wt } = await leftover();
    const other = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Price list' }, 'gabor');
    await rt.orchestrator.start(other.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const kept = rt.worktrees.forWorkItem(other.id)!;
    writeFileSync(join(kept.path, 'notes.md'), 'still useful\n');

    expect(await discardSetAsideLeftovers(rt.git, project.id, [item.id, 'not-a-task'], 'Leo')).toEqual([item.id]);
    expect(existsSync(join(wt.path, 'draft.css'))).toBe(false);
    expect((await rt.git.changes(project.id)).map((c) => c.scope)).toEqual([kept.id]);
    expect(rt.events.projectHistory(project.id, 'git.discarded')).toMatchObject([{ actor: 'Leo', payload: { workItemId: item.id } }]);
  });
});
