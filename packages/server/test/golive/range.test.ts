/**
 * What a publish carries (golive/range.ts): the work items merged into the branch since the commit
 * that is live, read from the integrations and checked against git, and whether a change touches the
 * database's migrations.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/db.ts';
import { git, gitText } from '../../src/git.ts';
import { branchTip, changeOf, MIGRATION_PATH, unpublished } from '../../src/golive/range.ts';
import { cleanup, makeRepo, scratchDir } from '../helpers.ts';

const AT = '2026-10-22T10:00:00.000Z';
let dir: string;
let repo: string;
let db: Db;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
  db = openDatabase(':memory:');
  projectId = randomUUID();
  db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES (?, 'shop', ?, 'main', ?, ?)").run(projectId, repo, AT, AT);
});

afterEach(() => {
  db.close();
  cleanup(dir);
});

/** A commit on main with these files; its sha. */
async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  return gitText(repo, ['rev-parse', 'HEAD']);
}

/** A done work item and its completed integration into `branch` at `mergeSha`. */
function merged(title: string, mergeSha: string, branch = 'main', state = 'completed'): string {
  const id = randomUUID();
  db.prepare("INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES (?, ?, 'task', ?, 'medium', 'done', ?, ?)").run(id, projectId, title, AT, AT);
  db.prepare('INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), projectId, id, state, branch, mergeSha, mergeSha, mergeSha, '{}', new Date().toISOString());
  return id;
}

const deps = () => ({ db, repoPath: repo, branch: 'main' });

describe('unpublished', () => {
  it('lists merges after the live commit only', async () => {
    const first = await commit({ 'a.txt': 'a' }, 'a');
    const a = merged('A', first);
    const second = await commit({ 'b.txt': 'b' }, 'b');
    const b = merged('B', second);
    const third = await commit({ 'c.txt': 'c' }, 'c');
    const c = merged('C', third);
    const tip = await branchTip(repo, 'main');
    expect(tip).toBe(third);
    expect(await unpublished(deps(), projectId, first, tip)).toEqual([{ workItemId: b, mergeSha: second }, { workItemId: c, mergeSha: third }]);
    expect(await unpublished(deps(), projectId, third, tip)).toEqual([]);
    expect(a).toBeTruthy();
  });

  it('all merges when nothing is live', async () => {
    const first = await commit({ 'a.txt': 'a' }, 'a');
    const a = merged('A', first);
    expect(await unpublished(deps(), projectId, null, first)).toEqual([{ workItemId: a, mergeSha: first }]);
    expect(await unpublished(deps(), projectId, 'f'.repeat(40), first)).toEqual([{ workItemId: a, mergeSha: first }]);
  });

  it('ignores integrations into another branch, and ones that did not complete', async () => {
    const first = await commit({ 'a.txt': 'a' }, 'a');
    merged('Elsewhere', first, 'develop');
    merged('Conflict', first, 'main', 'conflict');
    expect(await unpublished(deps(), projectId, null, first)).toEqual([]);
  });

  it('a merge whose commit left the branch is not listed', async () => {
    const first = await commit({ 'a.txt': 'a' }, 'a');
    const second = await commit({ 'b.txt': 'b' }, 'b');
    merged('Gone', second);
    await git(repo, ['reset', '-q', '--hard', first]);
    expect(await unpublished(deps(), projectId, null, await branchTip(repo, 'main'))).toEqual([]);
  });
});

describe('changeOf', () => {
  it('changeOf finds a migration under database/migrations', async () => {
    const base = await commit({ 'app.js': '1' }, 'app');
    const plain = await commit({ 'app.js': '2', 'README.md': 'more' }, 'plain');
    const schema = await commit({ 'database/migrations/2026_10_22_000000_add_orders.php': '<?php' }, 'schema');
    expect(await changeOf(repo, base, plain)).toEqual({ files: 2, migrations: false });
    expect(await changeOf(repo, plain, schema)).toEqual({ files: 1, migrations: true });
    expect(await changeOf(repo, null, plain)).toMatchObject({ migrations: false });
  });

  it('knows the usual migration folders', () => {
    for (const path of ['database/migrations/x.php', 'prisma/migrations/2026/migration.sql', 'db/migrate/001_add.rb', 'src/migrations/0001.ts', 'migration/x.sql']) {
      expect(MIGRATION_PATH.test(path), path).toBe(true);
    }
    for (const path of ['src/app.ts', 'docs/migrating.md', 'migrations.md']) {
      expect(MIGRATION_PATH.test(path), path).toBe(false);
    }
  });
});
