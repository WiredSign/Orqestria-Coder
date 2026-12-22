import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git, gitText, parseWorktreeList } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: { rt: Runtime; dir: string }[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.close();
    cleanup(dir);
  }
});

async function finishedTask() {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: req => {
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'verified change\n');
    return { answer: 'done' };
  } }) });
  fixtures.push({ rt, dir });
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'owner');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'owner');
  }
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Verified feature' }, 'owner');
  await rt.orchestrator.start(item.id, 'owner');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return { rt, repo, project, item, base: await gitText(repo, ['rev-parse', 'main']) };
}

describe('integration verification gate', () => {
  it.each([false, true])('preserves a stale integration workspace before retry even when already merged: %s', async alreadyMerged => {
    const { rt, repo, project, item, base } = await finishedTask();
    const expectedMain = alreadyMerged ? (await rt.integration.integrate(item.id, 'owner')).mergeSha : base;
    const path = join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`);
    mkdirSync(path, { recursive: true });
    const data = Buffer.from('SQLite format 3\0preserved fixture');
    writeFileSync(join(path, 'state.sqlite'), data);
    await expect(rt.integration.integrate(item.id, 'owner')).rejects.toMatchObject({ code: 'conflict', details: { path } });
    expect(readFileSync(join(path, 'state.sqlite'))).toEqual(data);
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(expectedMain);
  });

  it('preserves a passing check workspace including extensionless SQLite while completing integration', async () => {
    const { rt, repo, project, item } = await finishedTask();
    const path = join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`);
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync("test-state", Buffer.from("SQLite format 3\\0preserved fixture"))'] } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'runtime', { automatic: true });
    expect(result).toMatchObject({ state: 'completed', details: { tests: { result: 'passed' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
    const retained = result.details.preservedWorkspace as string;
    expect(readFileSync(join(retained, 'test-state'), 'utf8')).toBe('SQLite format 3\0preserved fixture');
    expect(await gitText(retained, ['rev-parse', 'HEAD'])).toBe(result.mergeSha);
    expect(existsSync(path)).toBe(false);
    expect(rt.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', item.id)[0]?.payload)
      .toMatchObject({ source: retained, destination: retained, reason: 'database_retained' });
    expect((await rt.worktrees.finalizeIntegrated(rt.worktrees.forWorkItem(item.id)!.id, { actor: 'runtime' })).status).toBe('removed');
    expect(readFileSync(join(retained, 'test-state'), 'utf8')).toBe('SQLite format 3\0preserved fixture');
  });

  it('preserves a failed migration rehearsal and can retry without deleting its database', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync("migration.sqlite", "retained migration fixture");process.exit(1)'] } }, 'owner');
    const failed = await rt.integration.integrate(item.id, 'runtime', { automatic: true });
    expect(failed).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'failed' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    const retained = rt.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', item.id)[0]?.payload.destination as string;
    expect(readFileSync(join(retained, 'migration.sqlite'), 'utf8')).toBe('retained migration fixture');
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'process.exit(0)'] } }, 'owner');
    expect((await rt.integration.integrate(item.id, 'runtime', { automatic: true })).state).toBe('completed');
    expect(readFileSync(join(retained, 'migration.sqlite'), 'utf8')).toBe('retained migration fixture');
  });

  it.each([false, true])('preserves an owned historical workspace in place, including after another failed check: %s', async laterFailed => {
    const { rt, repo, project, item, base } = await finishedTask();
    const path = join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`);
    const branchSha = await gitText(rt.worktrees.forWorkItem(item.id)!.path, ['rev-parse', 'HEAD']);
    await git(repo, ['worktree', 'add', '--detach', path, branchSha]);
    writeFileSync(join(path, 'index.sqlite'), 'preserved search index fixture');
    rt.db.prepare('INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('historical-retained', project.id, item.id, 'tests_failed', 'main', base, branchSha, branchSha,
        JSON.stringify({ reason: 'integration_database_retained', path, tests: { result: 'passed' } }), new Date().toISOString());
    if (laterFailed) {
      rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync("new.sqlite", "new retained data");process.exit(1)'] } }, 'owner');
      expect((await rt.integration.integrate(item.id, 'runtime', { automatic: true })).state).toBe('tests_failed');
      rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'process.exit(0)'] } }, 'owner');
    }
    const result = await rt.integration.integrate(item.id, 'runtime', { automatic: true });
    expect(result.state).toBe('completed');
    const retained = rt.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', item.id)[0]?.payload.destination as string;
    expect(readFileSync(join(retained, 'index.sqlite'), 'utf8')).toBe('preserved search index fixture');
    expect(await gitText(retained, ['rev-parse', 'HEAD'])).toBe(branchSha);
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
    expect(retained).toBe(path);
    expect((await rt.worktrees.finalizeIntegrated(rt.worktrees.forWorkItem(item.id)!.id, { actor: 'runtime' })).status).toBe('removed');
    expect(readFileSync(join(path, 'index.sqlite'), 'utf8')).toBe('preserved search index fixture');
    if (laterFailed) {
      const newer = rt.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', item.id)[1]?.payload.destination as string;
      expect(readFileSync(join(newer, 'new.sqlite'), 'utf8')).toBe('new retained data');
    }
  });

  it('does not replace a recorded test failure when the preservation audit cannot be written', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync("state.sqlite", "audit outage data");process.exit(1)'] } }, 'owner');
    const append = rt.events.append.bind(rt.events);
    vi.spyOn(rt.events, 'append').mockImplementation(input => {
      if (['integration.workspace_preserved', 'integration.cleanup_blocked'].includes(input.type)) throw new Error('fixture audit write failed');
      return append(input);
    });
    const result = await rt.integration.integrate(item.id, 'runtime', { automatic: true });
    expect(result).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'failed' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    const kept = parseWorktreeList(await gitText(repo, ['worktree', 'list', '--porcelain'])).find(entry => entry.head === result.mergeSha)!;
    expect(readFileSync(join(kept.path, 'state.sqlite'), 'utf8')).toBe('audit outage data');
  });

  it('does not advance main when a passing check modified tracked source after the merge commit', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'require("node:fs").writeFileSync("implementation.txt", "changed by test\\n")'] } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'tests_failed', details: { reason: 'test_modified_tracked_files', tests: { result: 'failed' }, paths: ['implementation.txt'] } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    expect(rt.worktrees.forWorkItem(item.id)?.status).toBe('active');
  });

  it('leaves main unchanged when the configured check cannot start', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: ['orqestria-nonexistent-check'] } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'not_started', command: ['orqestria-nonexistent-check'] } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    expect(rt.worktrees.forWorkItem(item.id)?.status).toBe('active');
  });

  it('leaves main unchanged and does not execute a configured destructive check', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: ['php', 'artisan', 'migrate:fresh'] } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'unsafe', reason: 'resets_database' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
  });

  it('runs the configured affected check on the combined merge result', async () => {
    const { rt, repo, project, item } = await finishedTask();
    writeFileSync(join(repo, 'main-only.txt'), 'concurrent main change\n');
    await git(repo, ['add', 'main-only.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Concurrent main change']);
    const affected = [process.execPath, '-e', 'const fs=require("fs");process.exit(fs.existsSync("main-only.txt")&&fs.existsSync("implementation.txt")?0:1)'];
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'process.exit(1)'], testCommandAffected: affected } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'completed', details: { tests: { result: 'passed', command: affected, scope: 'affected', fallback: false } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
    expect(readdirSync(join(rt.config.worktreeRoot, project.id)).filter(name => name.startsWith('_integration-'))).toEqual([]);
    expect(parseWorktreeList(await gitText(repo, ['worktree', 'list', '--porcelain'])).filter(entry => entry.path.includes('_integration-'))).toEqual([]);
  });

  it('honors an explicit full check even when the affected command would pass', async () => {
    const { rt, repo, project, item, base } = await finishedTask();
    rt.projects.update(project.id, { settings: { testCommand: [process.execPath, '-e', 'process.exit(1)'], testCommandAffected: [process.execPath, '-e', 'process.exit(0)'] } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner', { testScope: 'all' });
    expect(result).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'failed', scope: 'all', fallback: false } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
    expect(readdirSync(join(rt.config.worktreeRoot, project.id)).filter(name => name.startsWith('_integration-'))).toEqual([]);
  });

  it.each(['none', 'off'] as const)('records %s separately from passed tests', async kind => {
    const { rt, project, item } = await finishedTask();
    if (kind === 'off') rt.projects.update(project.id, { settings: { testCommand: false } }, 'owner');
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'completed', details: { tests: { result: kind, command: null } } });
  });

  /** Main gains a commit the task never saw while the task waits to be merged. */
  async function mainMoves(repo: string, file: string): Promise<string> {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), 'newer work on main\n');
    await git(repo, ['add', file]);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', `Main changes ${file}`]);
    return gitText(repo, ['rev-parse', 'main']);
  }

  it.each(['none', 'off'] as const)('holds an automatic merge with newer code on main when no check runs (%s)', async kind => {
    const { rt, repo, project, item } = await finishedTask();
    if (kind === 'off') rt.projects.update(project.id, { settings: { testCommand: false } }, 'owner');
    const moved = await mainMoves(repo, 'lib.js');
    await expect(rt.integration.integrate(item.id, 'runtime', { automatic: true }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: 'unverified_merge', targetBranch: 'main' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(moved);
    expect(rt.integration.list(item.id)).toEqual([]);
    expect(rt.worktrees.forWorkItem(item.id)?.status).toBe('active');
    expect(existsSync(join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`))).toBe(false);
  });

  it.each([
    ['main has not moved', null, true],
    ['main changed only documentation', 'docs/notes.md', true],
    ['a person integrates it', 'lib.js', false],
  ] as const)('merges without a check when %s', async (_, file, automatic) => {
    const { rt, repo, item } = await finishedTask();
    if (file) await mainMoves(repo, file);
    const result = await rt.integration.integrate(item.id, 'owner', automatic ? { automatic: true } : {});
    expect(result).toMatchObject({ state: 'completed', details: { tests: { result: 'none' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
  });

  it('checks scripts in the merge result rather than the old project checkout', async () => {
    const { rt, repo, item, base } = await finishedTask();
    const worktree = rt.worktrees.forWorkItem(item.id)!;
    const files = {
      'package.json': JSON.stringify({ scripts: { test: 'npm run reset', reset: 'php artisan migrate:fresh' } }),
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(worktree.path, path)), { recursive: true });
      writeFileSync(join(worktree.path, path), content);
    }
    await git(worktree.path, ['add', 'package.json']);
    await git(worktree.path, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Changed test script']);
    const result = await rt.integration.integrate(item.id, 'owner');
    expect(result).toMatchObject({ state: 'tests_failed', details: { tests: { result: 'unsafe' } } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(base);
  });
});
