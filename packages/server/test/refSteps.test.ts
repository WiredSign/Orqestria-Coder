import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRefSteps, parseRefSteps, REFS_FENCE } from '../src/refSteps.ts';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function repo(): Promise<{ dir: string; run: (...args: string[]) => string }> {
  const dir = await mkdtemp(join(tmpdir(), 'orq-refs-'));
  dirs.push(dir);
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  run('init', '-q', '-b', 'main');
  run('commit', '-q', '--allow-empty', '-m', 'base');
  run('switch', '-q', '-c', 'old/merged'); run('switch', '-q', 'main');
  run('switch', '-q', '-c', 'old/unique'); run('commit', '-q', '--allow-empty', '-m', 'only here'); run('switch', '-q', 'main');
  run('switch', '-q', '-c', 'old/archived'); run('commit', '-q', '--allow-empty', '-m', 'archived work'); run('switch', '-q', 'main');
  return { dir, run };
}

describe('ref steps a work item names', () => {
  it('reads the newest fenced block and drops malformed steps', () => {
    const answer = `Done.\n\`\`\`${REFS_FENCE}\n[{"op":"tag","name":"a","target":"b"},{"op":"delete_branch","name":"x"},{"op":"push","name":"y"},{"op":"tag","name":"z"}]\n\`\`\``;
    expect(parseRefSteps(answer)).toEqual([{ op: 'tag', name: 'a', target: 'b' }, { op: 'delete_branch', name: 'x' }]);
    expect(parseRefSteps('no block')).toEqual([]);
  });

  it('tags first, then deletes only branches whose commits stay reachable; never the default branch or one checked out', async () => {
    const { dir, run } = await repo();
    const archivedTip = run('rev-parse', 'old/archived');
    const uniqueTip = run('rev-parse', 'old/unique');
    const outcomes = await applyRefSteps(dir, 'main', [
      { op: 'delete_branch', name: 'old/archived' },
      { op: 'delete_branch', name: 'old/merged' },
      { op: 'delete_branch', name: 'old/unique' },
      { op: 'delete_branch', name: 'main' },
      { op: 'tag', name: 'archive/old/archived', target: 'old/archived' },
    ], dir);
    expect(outcomes.map((o) => [o.step.op, o.step.name, o.result, o.reason])).toEqual([
      ['tag', 'archive/old/archived', 'applied', undefined],
      ['delete_branch', 'old/archived', 'applied', undefined],
      ['delete_branch', 'old/merged', 'applied', undefined],
      ['delete_branch', 'old/unique', 'skipped', 'would_lose_commits'],
      ['delete_branch', 'main', 'skipped', 'default_branch'],
    ]);
    expect(run('rev-parse', 'archive/old/archived')).toBe(archivedTip);
    expect(run('rev-parse', 'old/unique')).toBe(uniqueTip);
    expect(run('branch', '--list', 'old/archived', 'old/merged')).toBe('');
  });

  it('never moves an existing tag and keeps a branch a worktree has checked out', async () => {
    const { dir, run } = await repo();
    run('tag', 'keep', 'old/unique');
    run('switch', '-q', 'old/merged');
    const outcomes = await applyRefSteps(dir, 'main', [{ op: 'tag', name: 'keep', target: 'main' }, { op: 'tag', name: 'keep', target: 'old/unique' }, { op: 'delete_branch', name: 'old/merged' }], dir);
    expect(outcomes.map((o) => o.result + (o.reason ? `:${o.reason}` : ''))).toEqual(['skipped:tag_exists', 'already', 'skipped:checked_out']);
    expect(run('rev-parse', 'keep')).toBe(run('rev-parse', 'old/unique'));
  });
});
