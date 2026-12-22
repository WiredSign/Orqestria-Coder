import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { git } from '../src/git.ts';
import * as gitCalls from '../src/git.ts';
import { RoadmapLeftovers } from '../src/roadmap/leftovers.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  rt.close();
  cleanup(dir);
});

const at = '2026-10-25T00:00:00.000Z';

async function commitIn(cwd: string, file: string): Promise<void> {
  writeFileSync(join(cwd, file), `${file}\n`);
  await git(cwd, ['add', file]);
  await git(cwd, ['-c', 'user.name=Leo', '-c', 'user.email=leo@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', file]);
}

/** A work item with an Orqestria worktree on `branch`, one commit on it, and a lead execution by `agent`. */
async function orqestriaWork(branch: string, state: 'done' | 'running', agent = 'Leo') {
  const item = rt.workItems.create({ projectId, type: 'task', title: `Work on ${branch}` }, 't');
  const path = join(dir, 'worktrees', branch.replace('/', '-'));
  await git(repo, ['worktree', 'add', '-q', path, '-b', branch]);
  await commitIn(path, `${branch.replace('/', '-')}.txt`);
  rt.db.prepare(`INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'main', 'x', 'active', ?, ?)`).run(randomUUID(), projectId, item.id, path, branch, at, at);
  const agentId = rt.agents.create({ name: agent, role: 'Lead developer', provider: 'claude-code' }, 't').id;
  const runId = randomUUID();
  const attemptId = randomUUID();
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, budget, execution_count, created_at, updated_at)
    VALUES (?, ?, ?, 'small', '["implementation"]', ?, 0, '{"maxExecutions":5}', 1, ?, ?)`).run(runId, projectId, item.id, state === 'done' ? 'completed' : 'active', at, at);
  rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, created_at, updated_at)
    VALUES (?, ?, 'implementation', 1, 'complete', ?, ?, ?)`).run(attemptId, runId, agentId, at, at);
  rt.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at)
    VALUES (?, ?, ?, ?, ?, 'lead', 'claude-code', 'workspace_write', ?, 'succeeded', ?)`).run(randomUUID(), projectId, runId, attemptId, agentId, randomUUID(), at);
  const steps = state === 'done' ? (['ready', 'running', 'validating', 'done'] as const) : (['ready', 'running'] as const);
  for (const to of steps) rt.workItems.transition(item.id, to, { actor: 't' });
  return { item, path };
}

describe('Roadmap leftovers', () => {
  it('lists product files the default branch changed since the Roadmap began that no part owns', async () => {
    const leftovers = () => new RoadmapLeftovers({ db: rt.db, projects: rt.projects, roadmap: rt.roadmap }).get(projectId);
    await commitIn(repo, 'early.ts');
    expect((await leftovers()).unmapped).toEqual({ files: [], total: 0 });
    // Git dates are whole seconds: the Roadmap begins in a later second than the early commit.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    rt.roadmap.createItem({ projectId, parentId: null, title: 'Orders', committed: true, sources: [{ kind: 'code', path: 'orders.ts' }] }, 't');
    rt.roadmap.createItem({ projectId, parentId: null, title: 'Framework', committed: true, sources: [{ kind: 'code', path: 'app/' }] }, 't');
    mkdirSync(join(repo, 'test'));
    mkdirSync(join(repo, 'app'));
    for (const file of ['orders.ts', 'shop.ts', 'notes.md', 'test/shop.test.ts', 'app/kernel.ts']) await commitIn(repo, file);
    expect((await leftovers()).unmapped).toEqual({ files: ['shop.ts'], total: 1 });
  });

  it("lists a done work item's unmerged branch with its agents", async () => {
    const { item, path } = await orqestriaWork('orq/x', 'done');
    const leftovers = await new RoadmapLeftovers({ db: rt.db, projects: rt.projects }).get(projectId);
    expect(leftovers.branches).toEqual([expect.objectContaining({
      branch: 'orq/x', ahead: 1, owner: 'orqestria', reason: 'done', agents: ['Leo'], lastAuthor: 'Leo',
      workItem: { id: item.id, title: 'Work on orq/x', state: 'done', conversationId: null, why: null },
    })]);
    expect(leftovers.branches[0]!.worktreePath).toContain('orq-x');
    expect(leftovers.uncommitted).toEqual([]);
    expect(path).toContain('worktrees');
  });

  it('leaves out work in progress', async () => {
    const { path } = await orqestriaWork('orq/y', 'running');
    writeFileSync(join(path, 'draft.txt'), 'wip\n');
    const leftovers = await new RoadmapLeftovers({ db: rt.db, projects: rt.projects }).get(projectId);
    expect(leftovers.branches).toEqual([]);
    expect(leftovers.uncommitted).toEqual([]);
  });

  it('names other tools by their worktree folder', async () => {
    const path = join(dir, '.codex', 'worktrees', 'a', 'repo');
    mkdirSync(join(dir, '.codex', 'worktrees', 'a'), { recursive: true });
    await git(repo, ['worktree', 'add', '-q', path, '-b', 'feature']);
    await commitIn(path, 'feature.txt');
    writeFileSync(join(path, 'loose.txt'), 'x\n');
    const leftovers = await new RoadmapLeftovers({ db: rt.db, projects: rt.projects }).get(projectId);
    expect(leftovers.branches).toEqual([expect.objectContaining({ branch: 'feature', owner: 'codex', reason: 'no_work_item', workItem: null, agents: [] })]);
    expect(leftovers.uncommitted).toEqual([expect.objectContaining({ scope: 'worktree', branch: 'feature', files: 1, owner: 'codex' })]);
  });

  it('counts uncommitted changes of the checkout', async () => {
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    const leftovers = await new RoadmapLeftovers({ db: rt.db, projects: rt.projects }).get(projectId);
    expect(leftovers.uncommitted).toEqual([expect.objectContaining({ scope: 'checkout', branch: 'main', files: 2, incomplete: false, owner: 'person_or_tool', workItem: null })]);
    expect(leftovers.uncommitted[0]!.newestAt).toEqual(expect.any(String));
  });

  it('caps branches and marks a truncated status', async () => {
    await git(repo, ['checkout', '-q', '-b', 'base']);
    await commitIn(repo, 'base.txt');
    await git(repo, ['checkout', '-q', 'main']);
    for (let i = 0; i < 60; i++) await git(repo, ['branch', `b${String(i).padStart(2, '0')}`, 'base']);
    // Output beyond the bound is cut at a chunk boundary, so the status must be larger than one pipe chunk.
    mkdirSync(join(repo, 'generated'), { recursive: true });
    for (let i = 0; i < 2000; i++) writeFileSync(join(repo, 'generated', `module-${String(i).padStart(4, '0')}-with-a-long-name.ts`), 'x\n');
    const leftovers = await new RoadmapLeftovers({ db: rt.db, projects: rt.projects, statusMaxBytes: 10_000 }).get(projectId);
    expect(leftovers.branches).toHaveLength(50);
    expect(leftovers.uncommitted[0]).toEqual(expect.objectContaining({ scope: 'checkout', incomplete: true }));
  }, 60_000);

  it('serves the cache within a minute', async () => {
    let clock = 1_000_000;
    const leftovers = new RoadmapLeftovers({ db: rt.db, projects: rt.projects, now: () => clock });
    expect((await leftovers.get(projectId)).uncommitted).toEqual([]);
    expect(leftovers.cached(projectId)?.uncommitted).toEqual([]);
    writeFileSync(join(repo, 'later.txt'), 'x\n');
    clock += 10_000;
    expect((await leftovers.get(projectId)).uncommitted).toEqual([]);
    clock += 60_000;
    expect((await leftovers.get(projectId)).uncommitted).toHaveLength(1);
  });
});


describe('concurrent leftover requests', () => {
  it('runs one Git survey for overlapping requests, including an explicit refresh', async () => {
    writeFileSync(join(repo, 'draft.txt'), 'keep this work\n');
    const leftovers = new RoadmapLeftovers({ db: rt.db, projects: rt.projects });
    const realGit = gitCalls.git;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let surveys = 0;
    vi.spyOn(gitCalls, 'git').mockImplementation(async (...args) => {
      if (args[1][0] === 'worktree' && args[1][1] === 'list') {
        surveys += 1;
        await gate;
      }
      return realGit(...args);
    });
    const requests = [leftovers.get(projectId), leftovers.get(projectId, { maxAgeMs: 0 }), leftovers.get(projectId)];
    try {
      expect(surveys).toBe(1);
    } finally {
      release();
      const results = await Promise.all(requests);
      for (const result of results) expect(result.uncommitted).toEqual([expect.objectContaining({ files: 1, scope: 'checkout' })]);
    }
  });

  it('can retry after a failed Git survey without caching the failed request', async () => {
    const leftovers = new RoadmapLeftovers({ db: rt.db, projects: rt.projects });
    const unavailable = `${repo}-temporarily-unavailable`;
    renameSync(repo, unavailable);
    try {
      await expect(leftovers.get(projectId)).rejects.toThrow();
    } finally {
      renameSync(unavailable, repo);
    }
    writeFileSync(join(repo, 'recovered.txt'), 'recovered\n');
    expect((await leftovers.get(projectId)).uncommitted).toEqual([expect.objectContaining({ files: 1 })]);
  });

  it('keeps surveys of different projects independent', async () => {
    const otherRepo = await makeRepo(dir, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 't');
    writeFileSync(join(repo, 'ours.txt'), 'one\n');
    writeFileSync(join(otherRepo, 'theirs.txt'), 'two\n');
    writeFileSync(join(otherRepo, 'more.txt'), 'three\n');
    const leftovers = new RoadmapLeftovers({ db: rt.db, projects: rt.projects });
    const [first, second] = await Promise.all([leftovers.get(projectId), leftovers.get(other.id)]);
    expect(first.uncommitted).toEqual([expect.objectContaining({ path: repo, files: 1 })]);
    expect(second.uncommitted).toEqual([expect.objectContaining({ path: otherRepo, files: 2 })]);
  });
});
