/**
 * A run can rewrite its task worktree's `.git` pointer: Antigravity's file tool can, and Claude
 * Code's sandbox when the worktree's path holds a `[`. Pointed at a gitdir the run made in the
 * worktree, with a config that names a filter, the pointer would hand that program to the
 * orchestrator's next git call there. The server's git calls in a task worktree take its gitdir
 * from the project's repository instead, and a run that changed the pointer gets it put back and
 * is blocked (ENGINEERING.md "Programs the repository configures").
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, plainGit, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/**
 * What a run plants in `worktree`: a gitdir of its own (`planted/`) whose config names a clean
 * filter that creates `marker`, a .gitattributes that puts every file through it, and a `.git`
 * pointer to that gitdir.
 */
function plant(worktree: string, marker: string): void {
  plainGit(worktree, ['init', '-q', '--bare', 'planted']);
  const config = join(worktree, 'planted', 'config');
  plainGit(worktree, ['config', '-f', config, 'core.bare', 'false']);
  plainGit(worktree, ['config', '-f', config, 'filter.planted.clean', `touch '${marker}'; cat`]);
  writeFileSync(join(worktree, '.gitattributes'), '* filter=planted\n');
  writeFileSync(join(worktree, '.git'), 'gitdir: planted\n');
}

async function project(backend?: ScriptedBackend) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, backend ? { backend } : {});
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const registered = await rt.projects.register({ repoPath: repo }, 'test');
  return { rt, repo, project: registered, marker: join(dir, 'planted-ran') };
}

describe("A task worktree's .git pointer", () => {
  it("does not lead the orchestrator's git calls: the gitdir comes from the project's repository", async () => {
    const { rt, repo, project: p, marker } = await project();
    const item = rt.workItems.create({ projectId: p.id, type: 'subtask', title: 'Notes' }, 'gabor');
    const worktree = await rt.worktrees.create(item.id, { actor: 'gabor' });
    plant(worktree.path, marker);
    writeFileSync(join(worktree.path, 'notes.txt'), 'notes\n');

    const status = await rt.worktrees.status(worktree.id);
    expect(status.head).toBe(worktree.baseSha);
    expect(status.changes.map((c) => c.path)).toContain('notes.txt');
    const checkpoint = await rt.worktrees.checkpoint(worktree.id, { actor: 'Nova', message: 'Add the notes' });
    // The commit is on the task branch of the project's repository, not in the planted gitdir.
    expect(await gitText(repo, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(checkpoint!.sha);
    expect(await gitText(repo, ['show', `${checkpoint!.sha}:notes.txt`])).toBe('notes');
    expect((await rt.worktrees.diff(worktree.id)).stat).toContain('notes.txt');
    writeFileSync(join(worktree.path, 'later.txt'), 'later\n');
    expect((await rt.git.changes(p.id)).find((c) => c.scope === worktree.id)).toMatchObject({ head: checkpoint!.sha, files: [{ status: '??', path: 'later.txt' }] });
    expect(existsSync(marker)).toBe(false);

    // The program is live: git as a person runs it in the worktree follows the pointer and runs it.
    plainGit(worktree.path, ['hash-object', 'notes.txt']);
    expect(existsSync(marker)).toBe(true);
  });

  it('is put back after a run that changed it, and the run is blocked', async () => {
    let marker = '';
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (req.mode !== 'workspace_write') return { answer: `# ${req.phase}\n\nContent.` };
      plant(req.cwd, marker);
      writeFileSync(join(req.cwd, 'notes.txt'), 'notes\n');
      return { answer: 'Wrote notes.txt.' };
    };
    const backend = new ScriptedBackend({ script });
    const { rt, repo, project: p, marker: planted } = await project(backend);
    marker = planted;
    rt.agents.create({ name: 'Nova', role: 'Lead developer', provider: 'antigravity', preferredModel: null, fallbackModels: [] } as never, 'test');
    rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] } as never, 'test');
    rt.agents.create({ name: 'Leo', role: 'QA reviewer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
    const item = rt.workItems.create({ projectId: p.id, type: 'subtask', title: 'Add notes', acceptance: ['notes.txt exists'] }, 'gabor');

    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const lead = backend.calls.find((c) => c.mode === 'workspace_write')!;
    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'git_pointer_changed', role: 'lead', agent: lead.agent.name });
    const worktree = rt.worktrees.forWorkItem(item.id)!;
    const gitDir = join(repo, '.git', 'worktrees', basename(worktree.path));
    expect(readFileSync(join(worktree.path, '.git'), 'utf8')).toBe(`gitdir: ${gitDir}\n`);
    expect(plainGit(worktree.path, ['rev-parse', '--absolute-git-dir']).stdout.trim()).toBe(gitDir);
    const restored = rt.events.readAfter({ projectId: p.id, limit: 5000 }).find((e) => e.type === 'worktree.git_pointer_restored');
    expect(restored?.payload).toMatchObject({ worktreeId: worktree.id, workItemId: item.id, found: 'gitdir: planted' });
    // No checkpoint was made of the run's work, and nothing ran the planted filter.
    expect(await gitText(repo, ['rev-parse', `refs/heads/${worktree.branch}`])).toBe(worktree.baseSha);
    expect(existsSync(marker)).toBe(false);
    // With the pointer back, git as a person runs it in the worktree no longer finds the filter.
    plainGit(worktree.path, ['hash-object', 'notes.txt']);
    expect(existsSync(marker)).toBe(false);
  });
});
