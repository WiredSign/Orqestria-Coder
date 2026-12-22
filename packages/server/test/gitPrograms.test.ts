/**
 * A repository's own config can name programs git runs: a filter driver (with a .gitattributes,
 * which an agent can write in its worktree), an fsmonitor hook, a gpg program for the signatures a
 * log shows or a merge verifies. The Git page's reads run none of them, and Orqestria's merges no
 * gpg; a person's own commit still runs the filters (ENGINEERING.md "Programs the repository
 * configures").
 */
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { git, gitText, withConfig } from '../src/git.ts';
import type { CommitInput } from '../src/gitView.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, plainGit, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A program that notes `name` in the fixture's `ran` file whenever git runs it, then does `body`. */
function program(name: string, body = 'exit 1'): string {
  const path = join(dir!, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\necho ${name} >> '${join(dir!, 'ran')}'\n${body}\n`, { mode: 0o755 });
  return path;
}

/** The programs git ran since the last `forget()`, in order. */
const ran = () => (existsSync(join(dir!, 'ran')) ? readFileSync(join(dir!, 'ran'), 'utf8').split('\n').filter(Boolean) : []);
const forget = () => rmSync(join(dir!, 'ran'), { force: true });

async function asSeen(rt: Runtime, projectId: string, request: Omit<CommitInput, 'seen'>): Promise<CommitInput> {
  const files = (await rt.git.changes(projectId)).find((c) => c.scope === request.scope)?.files ?? [];
  return { ...request, seen: files.filter((f) => request.paths.includes(f.path)) };
}

/**
 * A project whose repository config names a clean and smudge filter (required), an fsmonitor hook,
 * and a gpg program with `log.showSignature`; HEAD claims a signature. The checkout and a task
 * worktree each have a .gitattributes that puts every .txt file through the filter, a tracked file
 * changed so that git can only tell by reading it (the same size, another time), and a new file.
 * The checkout's submodule has a filter of its own, and a file changed the same way.
 */
async function armed() {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  await git(repo, ['config', 'user.name', 'Gábor Teszt']);
  await git(repo, ['config', 'user.email', 'gabor@localhost']);
  writeFileSync(join(repo, 'notes.txt'), 'one\n');
  // A submodule: a repository of its own in the checkout, with its own config.
  const sub = join(repo, 'lib');
  mkdirSync(sub);
  await git(sub, ['init', '-q']);
  writeFileSync(join(sub, 'lib.txt'), 'lib\n');
  await git(sub, ['add', 'lib.txt']);
  await git(sub, ['-c', 'user.name=Lib', '-c', 'user.email=lib@localhost', 'commit', '-q', '-m', 'Add the lib']);
  await git(repo, ['add', 'notes.txt', 'lib']);
  await git(repo, ['commit', '-q', '-m', 'Add the notes']);
  const parent = await gitText(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'signed.txt'), 'signed\n');
  await git(repo, ['add', 'signed.txt']);
  const tree = await gitText(repo, ['write-tree']);
  const raw = join(dir, 'signed-commit');
  writeFileSync(raw, [
    `tree ${tree}`, `parent ${parent}`, 'author Gábor <gabor@localhost> 1792400000 +0000', 'committer Gábor <gabor@localhost> 1792400000 +0000',
    'gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' iQEzBAABCAAdFiEE', ' -----END PGP SIGNATURE-----', '', 'Add the signed notes', '',
  ].join('\n'));
  const signed = await gitText(repo, ['hash-object', '-t', 'commit', '-w', '--no-filters', '--', raw]);
  await git(repo, ['update-ref', 'refs/heads/main', signed]);
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Notes' }, 'gabor');
  const worktree = await rt.worktrees.create(item.id, { actor: 'gabor' });

  await git(repo, ['config', 'filter.mark.clean', program('clean', 'cat')]);
  await git(repo, ['config', 'filter.mark.smudge', program('smudge', 'cat')]);
  await git(repo, ['config', 'filter.mark.required', 'true']);
  await git(repo, ['config', 'core.fsmonitor', program('fsmonitor')]);
  await git(repo, ['config', 'log.showSignature', 'true']);
  await git(repo, ['config', 'gpg.program', program('gpg')]);
  await git(sub, ['config', 'filter.lib.clean', program('submodule-clean', 'cat')]);
  writeFileSync(join(sub, '.gitattributes'), '*.txt filter=lib\n');
  for (const folder of [repo, worktree.path]) {
    writeFileSync(join(folder, '.gitattributes'), '*.txt filter=mark\n');
    writeFileSync(join(folder, 'notes.txt'), 'two\n');
    writeFileSync(join(folder, 'draft.txt'), 'a draft\n');
  }
  writeFileSync(join(sub, 'lib.txt'), 'LIB\n');
  for (const file of [join(repo, 'notes.txt'), join(worktree.path, 'notes.txt'), join(sub, 'lib.txt')]) utimesSync(file, new Date('2020-01-01'), new Date('2020-01-01'));
  forget();
  return { rt, project, repo, signed, worktree };
}

describe('Git page: programs the repository configures', () => {
  it('runs none of them on the reads of the page', async () => {
    const { rt, project, repo, signed, worktree } = await armed();
    const files = [{ status: ' M', path: 'notes.txt' }, { status: '??', path: '.gitattributes' }, { status: '??', path: 'draft.txt' }];

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect(page.commits.map((c) => c.subject)).toEqual(['Add the signed notes', 'Add the notes', 'init']);
    expect(await rt.git.changes(project.id)).toMatchObject([{ scope: 'checkout', files }, { scope: worktree.id, files }]);
    expect(await rt.git.commitDetail(project.id, signed)).toMatchObject({ files: [{ status: 'A', path: 'signed.txt' }] });
    expect((await rt.git.commitFileDiff(project.id, signed, 'signed.txt')).patch).toContain('+signed');
    for (const scope of ['checkout', worktree.id]) {
      expect((await rt.git.changesFileDiff(project.id, scope, 'notes.txt')).patch).toContain('-one\n+two');
      const draft = (await rt.git.changesFileDiff(project.id, scope, 'draft.txt')).patch;
      expect(draft.split('\n').slice(0, 2)).toEqual(['diff --git a/draft.txt b/draft.txt', 'new file mode 100644']);
      expect(draft).toContain('+++ b/draft.txt\n@@ -0,0 +1 @@\n+a draft');
    }
    expect(ran()).toEqual([]);

    // The programs are live: git as a person runs it runs each of them.
    plainGit(repo, ['status', '--porcelain'], { GIT_OPTIONAL_LOCKS: '0' });
    plainGit(repo, ['show', '--format=', '--name-status', signed]);
    expect(new Set(ran())).toEqual(new Set(['clean', 'fsmonitor', 'submodule-clean', 'gpg']));
  });

  it("still runs the filters on a person's commit, and nothing else", async () => {
    const { rt, project, repo } = await armed();
    const request = await asSeen(rt, project.id, { scope: 'checkout', paths: ['draft.txt'], message: 'Add the draft' });

    const result = await rt.git.commit(project.id, request, 'user');
    expect(await gitText(repo, ['show', `${result.sha}:draft.txt`])).toBe('a draft');
    expect(ran()).toContain('clean');
    expect(ran().filter((name) => name !== 'clean')).toEqual([]);
  });
});

describe("Orqestria's merges: programs the repository configures", () => {
  it('keeps automatic status, diffs and checkpoint staging from running workspace-controlled filters', async () => {
    const { repo, worktree } = await armed();
    // Even a repository-authored override must not reactivate the submodule's programs.
    writeFileSync(join(repo, '.gitmodules'), '[submodule "lib"]\n path = lib\n ignore = none\n');
    for (const cwd of [repo, worktree.path]) {
      await git(cwd, ['status', '--porcelain=v1']);
      expect(ran(), `status ${cwd}`).toEqual([]);
      await git(cwd, ['diff', '--']);
      expect(ran(), `diff ${cwd}`).toEqual([]);
      await git(cwd, ['add', '--all']);
      expect(ran(), `add ${cwd}`).toEqual([]);
    }
    expect(ran()).toEqual([]);
  });

  it('covers untracked embedded repositories and their nested gitlinks before automatic staging', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const embedded = join(repo, 'layers', 'embedded');
    const deep = join(embedded, 'deep');
    for (const folder of [embedded, deep]) {
      mkdirSync(folder, { recursive: true });
      await git(folder, ['init', '-q']);
      writeFileSync(join(folder, 'data.txt'), 'one\n');
      await git(folder, ['add', 'data.txt']);
      await git(folder, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Initial']);
    }
    await git(embedded, ['add', 'deep']);
    await git(embedded, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Nested']);
    for (const [folder, name] of [[embedded, 'embedded'], [deep, 'deep']] as const) {
      await git(folder, ['config', `filter.${name}.clean`, program(name, 'cat')]);
      writeFileSync(join(folder, '.gitattributes'), `*.txt filter=${name}\n`);
      writeFileSync(join(folder, 'data.txt'), 'two\n');
      utimesSync(join(folder, 'data.txt'), new Date('2020-01-01'), new Date('2020-01-01'));
    }
    // Once ordinary Git discovers the embedded repository, checking its staged gitlink
    // runs its own filter. The safe path must cover discovery and subsequent staging.
    plainGit(repo, ['add', '--all']);
    plainGit(repo, ['add', '--all']);
    expect(ran()).toContain('embedded');
    plainGit(repo, ['reset', '--mixed', 'HEAD']);
    forget();
    await git(repo, ['add', '--all']);
    expect(ran()).toEqual([]);
    expect((await git(repo, ['ls-files', '--stage'])).stdout).toContain('160000');
    await git(repo, ['add', '--all']);
    expect(ran()).toEqual([]);
    // A call rooted inside an existing submodule must also suppress its child's own names.
    await git(embedded, ['add', '--all']);
    expect(ran()).toEqual([]);
  });

  it('does not run named diff drivers or text conversion on automatic reads', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'data.txt'), 'one\n');
    writeFileSync(join(repo, '.gitattributes'), '*.txt diff=planted\n');
    await git(repo, ['add', '--all']);
    await git(repo, ['commit', '-m', 'base']);
    await git(repo, ['config', 'diff.planted.command', program('external-diff', 'exit 0')]);
    await git(repo, ['config', 'diff.planted.textconv', program('textconv', 'cat "$1"')]);
    writeFileSync(join(repo, 'data.txt'), 'two\n');
    expect((await git(repo, ['diff'])).stdout).toContain('+two');
    expect((await git(repo, ['show', 'HEAD', '--', 'data.txt'])).stdout).toContain('+one');
    expect(ran()).toEqual([]);
    plainGit(repo, ['diff']);
    expect(ran()).toContain('external-diff');
  });

  it('reports a conflict without executing a custom merge driver', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    writeFileSync(join(repo, 'data.txt'), 'base\n');
    writeFileSync(join(repo, '.gitattributes'), 'data.txt merge=planted\n');
    await git(repo, ['add', '--all']);
    await git(repo, ['commit', '-m', 'base']);
    await git(repo, ['checkout', '-b', 'other']);
    writeFileSync(join(repo, 'data.txt'), 'other\n');
    await git(repo, ['commit', '-am', 'other']);
    await git(repo, ['checkout', 'main']);
    writeFileSync(join(repo, 'data.txt'), 'main\n');
    await git(repo, ['commit', '-am', 'main']);
    await git(repo, ['config', 'merge.planted.driver', program('merge', 'exit 0')]);
    const merged = await git(repo, ['merge', '--no-edit', 'other'], { allowFailure: true });
    expect(merged.exitCode).not.toBe(0);
    expect(merged.stdout).toContain('CONFLICT');
    expect(ran()).toEqual([]);
  });

  it('verify no signature, so no gpg runs, whatever the repository says', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    // A tip that claims a signature: verifying it would run the gpg program.
    const parent = await gitText(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'signed.txt'), 'signed\n');
    await git(repo, ['add', 'signed.txt']);
    const tree = await gitText(repo, ['write-tree']);
    await git(repo, ['rm', '-q', '--cached', 'signed.txt']);
    rmSync(join(repo, 'signed.txt'));
    const raw = join(dir, 'signed-commit');
    writeFileSync(raw, [
      `tree ${tree}`, `parent ${parent}`, 'author Gábor <gabor@localhost> 1792400000 +0000', 'committer Gábor <gabor@localhost> 1792400000 +0000',
      'gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' iQEzBAABCAAdFiEE', ' -----END PGP SIGNATURE-----', '', 'Add the signed notes', '',
    ].join('\n'));
    const signed = await gitText(repo, ['hash-object', '-t', 'commit', '-w', '--no-filters', '--', raw]);
    await git(repo, ['config', 'merge.verifySignatures', 'true']);
    await git(repo, ['config', 'gpg.program', program('gpg')]);

    // The program is live: git as a person runs it refuses the merge after asking gpg.
    expect(plainGit(repo, ['merge', '--no-ff', '--no-edit', signed]).status).not.toBe(0);
    expect(ran()).toEqual(['gpg']);
    forget();

    // As integration.ts and worktrees.ts merge (their SAFE_GIT, then the merge).
    const merge = await git(repo, [
      '-c', 'user.name=Orqestria', '-c', 'user.email=orqestria@localhost', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
      'merge', '--no-ff', '--no-log', '--no-edit', '-m', 'Integrate: Notes', signed,
    ], { allowFailure: true });
    expect(merge.exitCode).toBe(0);
    expect(await gitText(repo, ['rev-parse', 'HEAD^2'])).toBe(signed);
    expect(ran()).toEqual([]);
  });
});

describe('withConfig', () => {
  it('adds config entries after the ones the environment has', () => {
    const env = { PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Ada' };
    expect(withConfig(env, [['core.fsmonitor', 'false'], ['filter.a=b.clean', '']])).toEqual({
      ...env,
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'filter.a=b.clean', GIT_CONFIG_VALUE_2: '',
    });
    expect(withConfig({ PATH: '/bin' }, [['core.hooksPath', '/dev/null']])).toEqual({ PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' });
    expect(withConfig(env, [])).toEqual(env);
  });
});
