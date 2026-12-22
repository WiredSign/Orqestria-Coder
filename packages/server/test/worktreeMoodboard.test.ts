import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) rt.close();
  // Preserve fixture databases and their evidence; do not remove the scratch directories.
});

async function fixture() {
  const dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'human');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Implement accepted design' }, 'human');
  const wt = await rt.worktrees.create(item.id, { actor: 'human' });
  const input = { scopeId: 'run:design-attempt', expectedVersion: 0, cwd: wt.path, requestId: 'edit-design' };
  const copy = await rt.moodboard.createWorkingCopy(project.id, input, 'agent:designer');
  writeFileSync(copy.markdownPath, '# Retained draft\n\nUse generous spacing.\n');
  writeFileSync(join(copy.dir, 'images', 'draft.png'), Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'));
  return { dir, rt, repo, project, item, wt, copy, input };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function integrate(f: Fixture) {
  f.rt.db.prepare("UPDATE work_items SET state='done' WHERE id=?").run(f.item.id);
  expect((await f.rt.integration.integrate(f.item.id, 'human')).state).toBe('nothing_to_integrate');
}

describe('runtime-owned design working copies in Git worktrees', () => {
  it.each([false, true])('keeps only registered copies out of status, file context and checkpoint commits (pre-staged: %s)', async (preStaged) => {
    const { rt, wt, copy } = await fixture();
    writeFileSync(join(wt.path, 'feature.txt'), 'ordinary project work');
    writeFileSync(join(wt.path, '.orqestria', 'notes.txt'), 'ordinary project notes');
    writeFileSync(join(wt.path, '.orqestria', 'design-edit', 'user-notes.md'), 'unregistered project file');
    if (preStaged) await git(wt.path, ['add', '--all']);

    expect((await rt.worktrees.status(wt.id)).changes.map(change => change.path).sort())
      .toEqual(['.orqestria/design-edit/user-notes.md', '.orqestria/notes.txt', 'feature.txt']);
    expect((await rt.worktrees.files(wt.id)).paths.some(path => path.includes(copy.id))).toBe(false);
    expect((await rt.worktrees.diff(wt.id)).patch).not.toContain('Retained draft');
    expect((await rt.worktrees.changedFiles(wt.id)).some(path => path.includes(copy.id))).toBe(false);
    expect(await rt.worktrees.checkpoint(wt.id, { actor: 'orchestrator', message: 'Complete normal code changes' })).toMatchObject({ files: 3 });
    const committed = await gitText(wt.path, ['ls-tree', '-r', '--name-only', 'HEAD']);
    expect(committed).not.toContain(copy.id);
    expect(committed).toContain('feature.txt');
    expect(committed).toContain('.orqestria/notes.txt');
    expect(committed).toContain('.orqestria/design-edit/user-notes.md');
    expect(readFileSync(copy.markdownPath, 'utf8')).toContain('Retained draft');
    expect(await rt.worktrees.checkpoint(wt.id, { actor: 'orchestrator', message: 'No code changes' })).toBeNull();
  });

  it('preserves editable bytes and receipts through removal without granting expired authority', async () => {
    const f = await fixture();
    const { rt, wt, copy, project, input } = f;
    const beforeImage = readFileSync(join(copy.dir, 'images', 'draft.png'));
    await integrate(f);
    const remove = () => rt.worktrees.remove(wt.id, { actor: 'human' });
    expect((await remove()).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    const stored = rt.db.prepare('SELECT directory,cwd FROM moodboard_working_copies WHERE id=?').get(copy.id) as { directory: string; cwd: string };
    expect(stored.directory.startsWith(rt.config.home)).toBe(true);
    expect(readFileSync(join(stored.directory, 'design.md'), 'utf8')).toContain('Retained draft');
    expect(readFileSync(join(stored.directory, 'images', 'draft.png'))).toEqual(beforeImage);
    const retried = await rt.moodboard.createWorkingCopy(project.id, input, 'agent:designer');
    expect(retried.id).toBe(copy.id);
    expect(retried.dir).toBe(stored.directory);
    expect(retried.markdownPath).toBe(join(stored.directory, 'design.md'));
    await expect(rt.moodboard.importWorkingCopy(project.id, copy.id, {
      scopeId: input.scopeId, requestId: 'expired-scope', reason: 'Expired attempt', assertCurrent: () => { throw new Error('expired authority'); },
    }, 'agent:designer')).rejects.toThrow('expired authority');
    // A direct trusted-store read proves recovery storage remains usable; actual tool scope remains revoked above.
    const imported = await rt.moodboard.importWorkingCopy(project.id, copy.id, { scopeId: input.scopeId, requestId: 'recover', reason: 'Recover retained draft' }, 'agent:designer');
    expect(imported.proposal?.content).toContain('Retained draft');
    expect((await remove()).status).toBe('removed');
    expect(readFileSync(join(stored.directory, 'design.md'), 'utf8')).toContain('Retained draft');
  });

  it('does not move drafts when unrelated uncommitted work requires removal approval', async () => {
    const f = await fixture();
    await integrate(f);
    writeFileSync(join(f.wt.path, 'unfinished.txt'), 'keep this');
    await expect(f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).rejects.toMatchObject({ code: 'requires_approval' });
    expect(readFileSync(f.copy.markdownPath, 'utf8')).toContain('Retained draft');
    expect(readFileSync(join(f.wt.path, 'unfinished.txt'), 'utf8')).toBe('keep this');
  });

  it('preserves registered copies even when the project already ignores their directory', async () => {
    const f = await fixture();
    writeFileSync(join(f.wt.path, '.gitignore'), '.orqestria/design-edit/\n');
    await f.rt.worktrees.checkpoint(f.wt.id, { actor: 'orchestrator', message: 'Keep project ignore rules' });
    f.rt.db.prepare("UPDATE work_items SET state='done' WHERE id=?").run(f.item.id);
    expect((await f.rt.integration.integrate(f.item.id, 'human')).state).toBe('completed');
    expect((await f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).status).toBe('removed');
    const stored = f.rt.db.prepare('SELECT directory FROM moodboard_working_copies WHERE id=?').get(f.copy.id) as { directory: string };
    expect(readFileSync(join(stored.directory, 'design.md'), 'utf8')).toContain('Retained draft');
  });

  it('refuses a swapped source parent without following it or removing the worktree', async () => {
    const f = await fixture();
    await integrate(f);
    const elsewhere = join(f.dir, 'outside-drafts');
    mkdirSync(elsewhere);
    // Keep the real original tree intact, but replace the directory pointer used by cleanup.
    renameSync(join(f.wt.path, '.orqestria'), join(elsewhere, 'original'));
    symlinkSync(join(elsewhere, 'original'), join(f.wt.path, '.orqestria'));
    await expect(f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).rejects.toMatchObject({ code: 'requires_approval' });
    expect(existsSync(f.wt.path)).toBe(true);
    expect(readFileSync(join(elsewhere, 'original', 'design-edit', f.copy.id, 'design.md'), 'utf8')).toContain('Retained draft');
  });

  it('recovers a rename interrupted before its DB update after a runtime restart', async () => {
    const f = await fixture();
    await integrate(f);
    const prepare = f.rt.db.prepare.bind(f.rt.db);
    let interrupted = false;
    vi.spyOn(f.rt.db, 'prepare').mockImplementation((sql) => {
      if (!interrupted && sql.startsWith('UPDATE moodboard_working_copies SET cwd=')) {
        interrupted = true;
        throw new Error('interrupted after filesystem move');
      }
      return prepare(sql);
    });
    await expect(f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).rejects.toThrow('interrupted after filesystem move');
    expect(interrupted).toBe(true);
    expect(existsSync(f.copy.dir)).toBe(false);
    const proof = f.rt.events.matching(f.project.id, 'worktree.design_copy_preserving', 'copyId', f.copy.id)[0]!.payload;
    expect(readFileSync(join(String(proof.destination), 'design.md'), 'utf8')).toContain('Retained draft');
    expect(f.rt.db.prepare('SELECT directory FROM moodboard_working_copies WHERE id=?').get(f.copy.id)).toMatchObject({ directory: f.copy.dir });
    vi.restoreAllMocks();
    f.rt.close();
    runtimes.splice(runtimes.indexOf(f.rt), 1);
    const resumed = makeRuntime(f.dir);
    runtimes.push(resumed);
    expect((await resumed.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).status).toBe('removed');
    expect(resumed.db.prepare('SELECT directory FROM moodboard_working_copies WHERE id=?').get(f.copy.id)).toMatchObject({ directory: proof.destination });
    expect(resumed.events.matching(f.project.id, 'worktree.design_copy_preserving', 'copyId', f.copy.id)).toHaveLength(1);
    expect(resumed.events.matching(f.project.id, 'worktree.design_copy_preserved', 'copyId', f.copy.id)).toHaveLength(1);
    expect(readFileSync(join(String(proof.destination), 'design.md'), 'utf8')).toContain('Retained draft');
  });

  it('never overwrites a pre-existing recovery destination', async () => {
    const f = await fixture();
    await integrate(f);
    const destination = join(f.rt.config.home, 'design-working-copies', f.wt.id, '.orqestria', 'design-edit', f.copy.id);
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'keep.txt'), 'pre-existing recovery data');
    await expect(f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).rejects.toMatchObject({ code: 'conflict' });
    expect(readFileSync(join(destination, 'keep.txt'), 'utf8')).toBe('pre-existing recovery data');
    expect(readFileSync(f.copy.markdownPath, 'utf8')).toContain('Retained draft');
    expect(f.rt.db.prepare('SELECT directory FROM moodboard_working_copies WHERE id=?').get(f.copy.id)).toMatchObject({ directory: f.copy.dir });
  });

  it('rechecks directory identity after recording the move and preserves a swapped folder', async () => {
    const f = await fixture();
    await integrate(f);
    const original = `${f.copy.dir}-original`;
    const unsubscribe = f.rt.events.subscribe(event => {
      if (event.type !== 'worktree.design_copy_preserving') return;
      renameSync(f.copy.dir, original);
      mkdirSync(f.copy.dir);
      writeFileSync(join(f.copy.dir, 'design.md'), 'replacement data');
    });
    try {
      await expect(f.rt.worktrees.remove(f.wt.id, { actor: 'orchestrator' })).rejects.toMatchObject({ code: 'conflict' });
    } finally { unsubscribe(); }
    expect(readFileSync(join(original, 'design.md'), 'utf8')).toContain('Retained draft');
    expect(readFileSync(f.copy.markdownPath, 'utf8')).toBe('replacement data');
    expect(existsSync(f.wt.path)).toBe(true);
  });
});
