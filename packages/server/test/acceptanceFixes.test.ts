/**
 * Fixes found while designing the real-CLI acceptance run (ACCEPTANCE-REPORT.md):
 * orphaned agent CLIs after a runtime crash, epics whose planned items never started, and
 * dependent work that could not see its dependencies' code.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupAlive, runProcess, stopGroup } from '@orqestria/providers';
import { ScriptedBackend, type ExecutionBackend, type ExecutionRequest, type ExecutionResult, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });

/** What a cooperative lead does in merge resolution: keep both sides of every conflict. */
function resolveAll(cwd: string): void {
  for (const file of ['README.md', 'shared.txt']) {
    const path = join(cwd, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.replace(/^<{7}[^\n]*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7}[^\n]*\n?/gm, (_m, ours: string, theirs: string) => ours + theirs));
  }
}

async function setup(script: ScriptFn, options: { maxConcurrency?: number; settings?: Record<string, unknown>; processStartTime?: (pid: number) => Date | null } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend, ...(options.maxConcurrency ? { maxConcurrency: options.maxConcurrency } : {}), ...(options.processStartTime ? { processStartTime: options.processStartTime } : {}) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, ...(options.settings ? { settings: options.settings } : {}) }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, backend, project, repo, dir: dir! };
}

function types(rt: Runtime): string[] {
  return rt.events.readAfter({ after: 0, limit: 10_000 }).map((e) => e.type);
}

describe('Crash recovery stops orphaned agent CLIs', () => {
  it('stops a CLI that outlived its runtime and holds its interrupted write for reconciliation', async () => {
    dir = scratchDir();
    const base = dir;
    let pgid: number | undefined;
    // The "crashed" runtime: its CLI keeps running and its run never returns, like a killed process.
    const hanging: ExecutionBackend = {
      name: 'hanging',
      run: (request: ExecutionRequest) => {
        void runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          cwd: request.cwd,
          timeoutMs: 120_000,
          onSpawn: (p) => {
            pgid = p;
            request.onSpawn?.(p);
          },
        });
        return new Promise<ExecutionResult>(() => undefined);
      },
    };
    const rt1 = makeRuntime(base, {}, { backend: hanging });
    runtimes.push(rt1);
    const repo = await makeRepo(base);
    const project = await rt1.projects.register({ repoPath: repo }, 'test');
    for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
      rt1.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
    }
    const item = rt1.workItems.create({ projectId: project.id, type: 'subtask', title: 'Orphan' }, 'test');
    await rt1.orchestrator.start(item.id, 'test');
    for (let i = 0; i < 100 && !pgid; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    expect(pgid).toBeDefined();
    const row = rt1.db.prepare("SELECT id, pgid, started_at FROM executions WHERE state = 'running'").get() as { id: string; pgid: number; started_at: string };
    expect(row.pgid).toBe(pgid);
    expect(groupAlive(pgid!)).toBe(true);

    // A new runtime on the same data folder, as after a restart.
    const writer: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
      return { answer: 'done' };
    };
    // The start-time lookup is injected: the real one starts Windows PowerShell, whose cold start on a
    // loaded runner can outlast its 10 s limit, and an unanswered lookup rightly leaves an orphan alone
    // (the last test of this block). Here the OS says the CLI started when its execution did.
    const asked: number[] = [];
    const rt2 = makeRuntime(base, {}, {
      backend: new ScriptedBackend({ script: writer }),
      processStartTime: (pid) => {
        asked.push(pid);
        return new Date(Date.parse(row.started_at));
      },
    });
    runtimes.push(rt2);
    const { requeued, orphansStopped } = rt2.orchestrator.recover();
    expect(requeued).toHaveLength(0);
    expect(await orphansStopped).toEqual([row.id]);
    expect(asked).toEqual([pgid]);
    expect(groupAlive(pgid!)).toBe(false);
    expect(rt2.db.prepare('SELECT state FROM executions WHERE id = ?').get(row.id)).toEqual({ state: 'interrupted' });
    expect(types(rt2)).toEqual(expect.arrayContaining(['execution.interrupted', 'execution.orphan_stopped']));
    await rt2.orchestrator.waitForIdle();
    expect(rt2.workItems.get(item.id).state).toBe('blocked');
    expect(rt2.orchestrator.attempts(rt2.orchestrator.latestRun(item.id)!.id)[0]!.selection.recoveryRequired).toBe(true);
    // Two runtimes and a full run, and on Windows recovery stops the CLI with taskkill: several seconds
    // on GitHub's Windows runner, 0.5 s on a Mac.
  }, 60_000);

  it('goes on scheduling when a step after stopping the orphans throws, instead of failing the recovery', async () => {
    dir = scratchDir();
    const base = dir;
    let pgid: number | undefined;
    const hanging: ExecutionBackend = {
      name: 'hanging',
      run: (request: ExecutionRequest) => {
        void runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          cwd: request.cwd,
          timeoutMs: 120_000,
          onSpawn: (p) => {
            pgid = p;
            request.onSpawn?.(p);
          },
        });
        return new Promise<ExecutionResult>(() => undefined);
      },
    };
    const rt1 = makeRuntime(base, {}, { backend: hanging });
    runtimes.push(rt1);
    const project = await rt1.projects.register({ repoPath: await makeRepo(base) }, 'test');
    rt1.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const item = rt1.workItems.create({ projectId: project.id, type: 'subtask', title: 'Orphan' }, 'test');
    await rt1.orchestrator.start(item.id, 'test');
    for (let i = 0; i < 100 && !pgid; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    const row = rt1.db.prepare("SELECT id, started_at FROM executions WHERE state = 'running'").get() as { id: string; started_at: string };

    const rt2 = makeRuntime(base, {}, {
      backend: new ScriptedBackend({ script: async () => ({ answer: 'done' }) }),
      processStartTime: () => new Date(Date.parse(row.started_at)),
    });
    runtimes.push(rt2);
    const orchestrator = rt2.orchestrator as unknown as { resumeAfterRestart(): void; stoppingOrphans: boolean };
    const failing = vi.spyOn(orchestrator, 'resumeAfterRestart').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { orphansStopped } = rt2.orchestrator.recover();
      expect(await orphansStopped).toEqual([row.id]);
      expect(failing).toHaveBeenCalled();
      expect(orchestrator.stoppingOrphans).toBe(false);
      expect(groupAlive(pgid!)).toBe(false);
    } finally {
      quiet.mockRestore();
    }
  }, 60_000);

  /**
   * A project with a work item whose execution is recorded as running with `pgid` since January 2026,
   * and a live process (`other`) that the recovery may or may not take for that execution's CLI.
   */
  async function recoverOver(processStartTime: (pid: number) => Date | null) {
    const { rt, project } = await setup(async () => ({ answer: 'x' }), { processStartTime });
    let exited!: Promise<unknown>;
    const other = await new Promise<number>((resolve) => {
      exited = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dir!, timeoutMs: 30_000, onSpawn: resolve });
    });
    try {
      const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Reused pid' }, 'test');
      await rt.worktrees.create(item.id, { actor: 'test' });
      const runId = 'run-reuse';
      const attemptId = 'attempt-reuse';
      const old = '2026-01-01T00:00:00.000Z';
      const agent = rt.agents.list()[0]!;
      rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, budget, execution_count, created_at, updated_at)
        VALUES (?, ?, ?, 'small', '["implementation"]', 'active', 0, '{"maxExecutions":5}', 1, ?, ?)`).run(runId, project.id, item.id, old, old);
      rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, findings, selection, created_at, updated_at)
        VALUES (?, ?, 'implementation', 1, 'executing', '[]', '{}', ?, ?)`).run(attemptId, runId, old, old);
      rt.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at, pgid)
        VALUES ('exec-reuse', ?, ?, ?, ?, 'lead', 'claude-code', 'workspace_write', 'k', 'running', ?, ?)`).run(project.id, runId, attemptId, agent.id, old, other);
      rt.orchestrator.stop();
      const { orphansStopped } = rt.orchestrator.recover();
      return { stopped: await orphansStopped, alive: groupAlive(other), other };
    } finally {
      // Its process group on POSIX, its process tree on Windows; then its folder can be removed.
      await stopGroup(other, 500);
      await exited;
    }
  }

  it('leaves a process alone when its start time does not match the execution (pid reuse)', async () => {
    // The pid now belongs to a process that started months after the execution did.
    const asked: number[] = [];
    const { stopped, alive, other } = await recoverOver((pid) => {
      asked.push(pid);
      return new Date();
    });
    expect(asked).toEqual([other]);
    expect(stopped).toEqual([]);
    expect(alive).toBe(true);
  });

  it('leaves a process alone when the OS does not say when it started', async () => {
    // Nothing proves the process is the execution's CLI (the lookup failed or timed out), so it is not touched.
    const asked: number[] = [];
    const { stopped, alive, other } = await recoverOver((pid) => {
      asked.push(pid);
      return null;
    });
    expect(asked).toEqual([other]);
    expect(stopped).toEqual([]);
    expect(alive).toBe(true);
  });
});

describe('Epics run unattended', () => {
  const plan = JSON.stringify({
    items: [
      { key: 'slug', title: 'Add slugify', type: 'subtask', acceptance: ['slugify works'] },
      { key: 'title', title: 'Add titleCase', type: 'subtask', acceptance: ['titleCase works'] },
      { key: 'readme', title: 'Document both', type: 'subtask', dependsOn: ['slug', 'title'] },
    ],
  });

  it('starts planned items when they become ready, runs independent ones in parallel, and closes the epic', async () => {
    const active = new Set<string>();
    let peak = 0;
    // The independent items' implementation leads wait for each other (at most 2 s), instead of a
    // fixed sleep: worktrees are created one at a time per project, and under load creating the
    // second one takes longer than a short sleep, so the overlap depended on timing.
    const arrived = new Set<string>();
    let bothArrived!: () => void;
    const both = new Promise<void>((resolve) => (bothArrived = resolve));
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.phase === 'planning') return { answer: plan };
      // Children also see the epic's plan as context, so the item is read from its own "Work item" line.
      const title = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1] ?? '';
      const key = req.cwd;
      active.add(key);
      peak = Math.max(peak, active.size);
      if (req.phase === 'implementation' && title !== 'Document both') {
        arrived.add(title);
        if (arrived.size === 2) bothArrived();
        await Promise.race([both, new Promise((r) => setTimeout(r, 2_000))]);
      }
      active.delete(key);
      if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}-${title === 'Add slugify' ? 'slug' : title === 'Add titleCase' ? 'title' : 'readme'}.txt`), 'x\n');
      return { answer: 'done' };
    };
    const { rt, project } = await setup(script, { maxConcurrency: 4 });
    // Parallel starts on one CLI need a fresh quota reading (providerMonitor.ts, quotaFreshness).
    rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date().toISOString(), usedPercent: 0 })));
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'String helpers', description: 'Small string utilities with tests.' }, 'test');
    await rt.orchestrator.start(epic.id, 'test');
    await rt.orchestrator.waitForIdle();
    const children = rt.workItems.children(epic.id);
    expect(children.map((c) => [c.title, c.state])).toEqual([['Add slugify', 'done'], ['Add titleCase', 'done'], ['Document both', 'done']]);
    expect(rt.workItems.get(epic.id).state).toBe('done');
    expect(peak).toBeGreaterThanOrEqual(2);
    const started = rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'run.started');
    expect(started.filter((e) => e.actor === 'orchestrator')).toHaveLength(3);
    // The README work started from both function branches.
    const readme = children.find((c) => c.title === 'Document both')!;
    const wt = rt.worktrees.forWorkItem(readme.id)!;
    expect(existsSync(join(wt.path, 'implementation-slug.txt'))).toBe(true);
    expect(existsSync(join(wt.path, 'implementation-title.txt'))).toBe(true);
    expect((started.find((e) => e.payload.workItemId === readme.id)!.payload.basedOn as string[])).toHaveLength(2);
  });

  it('lets the dependent item resolve conflicting dependency branches, so the epic still finishes', async () => {
    const conflicting = JSON.stringify({ items: [
      { key: 'a', title: 'Write A', type: 'subtask' },
      { key: 'b', title: 'Write B', type: 'subtask' },
      { key: 'docs', title: 'Document A and B', type: 'subtask', dependsOn: ['a', 'b'] },
    ] });
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.phase === 'planning') return { answer: conflicting };
      const title = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1] ?? '';
      // Both independent items document themselves in the same file, as the real agents did; small work documents within implementation.
      if (req.mode === 'workspace_write' && req.phase === 'implementation' && title !== 'Document A and B') writeFileSync(join(req.cwd, 'README.md'), `# ${title}\n`);
      if (req.phase === 'merge_resolution') resolveAll(req.cwd);
      return { answer: 'done' };
    };
    const { rt, project } = await setup(script, { maxConcurrency: 4 });
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Conflicting docs', description: 'Two items that edit the same document.' }, 'test');
    await rt.orchestrator.start(epic.id, 'test');
    await rt.orchestrator.waitForIdle();
    const docs = rt.workItems.children(epic.id).find((c) => c.title === 'Document A and B')!;
    expect(docs.state).toBe('done');
    expect(rt.workItems.get(epic.id).state).toBe('done');
    const run = rt.orchestrator.latestRun(docs.id)!;
    expect(run.phases[0]).toBe('merge_resolution');
    const wt = rt.worktrees.forWorkItem(docs.id)!;
    // Both sides kept; which branch was the base depends on creation order.
    expect(readFileSync(join(wt.path, 'README.md'), 'utf8').trim().split('\n').sort()).toEqual(['# Write A', '# Write B']);
    expect(types(rt)).toEqual(expect.arrayContaining(['worktree.merge_resolved']));
  });

  it('blocks a planned item visibly when its automatic start fails', async () => {
    const { rt, project, repo } = await setup(async () => ({ answer: 'x' }));
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Holder' }, 'test');
    const child = rt.workItems.create({ projectId: project.id, parentId: epic.id, type: 'subtask', title: 'Planned', source: 'agent' }, 'test');
    // A branch with the name the item would get, holding work of its own, makes its worktree creation fail
    // (a leftover branch still at the base commit would be reclaimed).
    const { git } = await import('../src/git.ts');
    const work = (await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'work'])).stdout.trim();
    await git(repo, ['branch', `cai/${child.id.slice(0, 8)}-planned`, work]);
    rt.workItems.transition(child.id, 'ready', { actor: 'test' });
    (rt.orchestrator as unknown as { autoStart(id: string): void }).autoStart(child.id);
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(child.id).state).toBe('blocked');
    expect(types(rt)).toContain('run.autostart_failed');
    const { boardSnapshot } = await import('../src/board.ts');
    expect(boardSnapshot(rt, project.id).cards.find((c) => c.id === child.id)!.blockedReason).toMatch(/^Could not start automatically: Branch cai\//);
  });

  it('leaves planned items for a person when the project turns auto-start off', async () => {
    const script: ScriptFn = async (req) => (req.role === 'reviewer' ? { answer: APPROVE } : req.phase === 'planning' ? { answer: plan } : { answer: 'done' });
    const { rt, project } = await setup(script, { settings: { autoStartPlanned: false } });
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Manual', description: 'Planned work a person starts.' }, 'test');
    await rt.orchestrator.start(epic.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.children(epic.id).map((c) => c.state)).toEqual(['ready', 'ready', 'backlog']);
  });
});

describe('A phase that needs no changes', () => {
  it('gives reviewers the lead\u2019s explanation and asks them to check the files, instead of an empty diff', async () => {
    const reviewerPrompts: string[] = [];
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') {
        reviewerPrompts.push(req.prompt);
        return { answer: APPROVE };
      }
      if (req.mode === 'workspace_write' && req.phase === 'documentation') writeFileSync(join(req.cwd, 'notes.md'), 'x\n');
      return { answer: req.phase === 'implementation' ? 'README.md already documents both functions; nothing to change.' : 'done' };
    };
    const { rt, project } = await setup(script);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Already done' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    const impl = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'implementation')!;
    expect(rt.orchestrator.artifact(impl.artifactId!).content).toContain('README.md already documents both functions');
    expect(reviewerPrompts.some((p) => p.includes('The lead made no changes in this phase and explains why'))).toBe(true);
  });

  it('hands the reviewers the whole result, however long, when it changed no file', async () => {
    const report = `${'Sampled record, checked against its source. '.repeat(180)}\nLast measured value: 42 of 42.`;
    const reviewerPrompts: string[] = [];
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') {
        reviewerPrompts.push(req.prompt);
        return { answer: APPROVE };
      }
      if (req.mode === 'workspace_write' && req.phase === 'documentation') writeFileSync(join(req.cwd, 'notes.md'), 'x\n');
      return { answer: req.phase === 'implementation' ? report : 'done' };
    };
    const { rt, project } = await setup(script);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Audit the records' }, 'test');
    await rt.orchestrator.start(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const impl = rt.orchestrator.attempts(rt.orchestrator.latestRun(item.id)!.id).find((a) => a.phase === 'implementation')!;
    expect(rt.orchestrator.artifact(impl.artifactId!).content).toContain(report);
    expect(reviewerPrompts.some((p) => p.includes(report))).toBe(true);
  });
});

describe('Dependent work sees its dependencies', () => {
  const writes = (files: Record<string, string>): ScriptFn => async (req) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode === 'workspace_write' && req.phase === 'implementation') {
      const own = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1];
      for (const [title, [file, content]] of Object.entries(files).map(([t, v]) => [t, v.split('=')] as const)) {
        if (own === title) writeFileSync(join(req.cwd, file!), `${content}\n`);
      }
    }
    return { answer: 'done' };
  };

  it('starts B from A’s branch while A is not integrated, and only B’s own changes are in B’s diff', async () => {
    const { rt, project } = await setup(writes({ 'Write A': 'a.txt=from A', 'Write B': 'b.txt=from B' }));
    const a = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Write A' }, 'test');
    await rt.orchestrator.start(a.id, 'test');
    await rt.orchestrator.waitForIdle();
    const b = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Write B', dependsOn: [a.id] }, 'test');
    await rt.orchestrator.start(b.id, 'test');
    await rt.orchestrator.waitForIdle();
    const wt = rt.worktrees.forWorkItem(b.id)!;
    expect(readFileSync(join(wt.path, 'a.txt'), 'utf8')).toBe('from A\n');
    expect(wt.baseRef).toBe(rt.worktrees.forWorkItem(a.id)!.branch);
    const diff = await rt.worktrees.diff(wt.id);
    expect(diff.patch).toContain('b.txt');
    expect(diff.patch).not.toContain('a.txt');
  });

  // Six complete workflows, including guarded Git subprocesses, also run under full-suite load.
  it('starts with a merge-resolution phase when dependency branches conflict, and commits a merge with both parents', async () => {
    const script = (leaveMarkersOnce: boolean): ScriptFn => {
      let left = false;
      return async (req) => {
        if (req.role === 'reviewer') return { answer: APPROVE };
        const own = /Work item \([^)]*\): (.+)/.exec(req.prompt)?.[1];
        if (req.phase === 'merge_resolution') {
          expect(req.prompt).toContain('these files conflict:\n- shared.txt');
          if (leaveMarkersOnce && !left) {
            left = true;
            return { answer: 'I could not resolve it' };
          }
          resolveAll(req.cwd);
          return { answer: 'Kept both lines' };
        }
        if (req.mode === 'workspace_write' && req.phase === 'implementation') {
          if (own === 'Write A1') writeFileSync(join(req.cwd, 'shared.txt'), 'one\n');
          if (own === 'Write A2') writeFileSync(join(req.cwd, 'shared.txt'), 'two\n');
          if (own === 'Use both') writeFileSync(join(req.cwd, 'own.txt'), 'mine\n');
        }
        return { answer: 'done' };
      };
    };
    for (const leaveMarkersOnce of [false, true]) {
      const { rt, project, repo } = await setup(script(leaveMarkersOnce));
      const a1 = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Write A1' }, 'test');
      const a2 = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Write A2' }, 'test');
      await rt.orchestrator.start(a1.id, 'test');
      await rt.orchestrator.start(a2.id, 'test');
      await rt.orchestrator.waitForIdle();
      const c = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Use both', dependsOn: [a1.id, a2.id] }, 'test');
      const run = await rt.orchestrator.start(c.id, 'test');
      expect(run.phases).toEqual(['merge_resolution', 'implementation', 'testing']);
      await rt.orchestrator.waitForIdle();
      expect(rt.workItems.get(c.id).state).toBe('done');
      const wt = rt.worktrees.forWorkItem(c.id)!;
      expect(readFileSync(join(wt.path, 'shared.txt'), 'utf8').trim().split('\n').sort()).toEqual(['one', 'two']);
      expect(wt.mergeState).toMatchObject({ inProgress: null, pending: [] });
      const resolved = rt.events.readAfter({ after: 0, limit: 10_000 }).find((e) => e.type === 'worktree.merge_resolved')!;
      const { gitText } = await import('../src/git.ts');
      const parents = (await gitText(repo, ['rev-list', '--parents', '-n', '1', resolved.payload.sha as string])).split(' ');
      expect(parents).toHaveLength(3);
      expect((await gitText(repo, ['grep', '-c', '-E', '^(<<<<<<<|>>>>>>>)', resolved.payload.sha as string, '--', '.']).catch(() => ''))).toBe('');
      // Later phases review only the item's own change.
      const impl = rt.orchestrator.attempts(rt.orchestrator.latestRun(c.id)!.id).find((a) => a.phase === 'implementation')!;
      const artifact = rt.orchestrator.artifact(impl.artifactId!);
      expect(artifact.content).toContain('own.txt');
      expect(artifact.content).not.toContain('shared.txt');
      const resolutions = rt.orchestrator.attempts(rt.orchestrator.latestRun(c.id)!.id).filter((a) => a.phase === 'merge_resolution');
      if (leaveMarkersOnce) {
        expect(resolutions.map((a) => a.state)).toEqual(['revision_requested', 'complete']);
        expect(resolutions[0]!.outcome).toMatch(/conflict markers left in shared.txt; nothing was committed/);
        expect(resolutions[1]!.findings[0]).toMatchObject({ severity: 'major', location: 'shared.txt:1' });
      } else {
        expect(resolutions.map((a) => a.state)).toEqual(['complete']);
      }
      for (const r of runtimes.splice(0)) r.close();
      cleanup(dir!);
      dir = undefined;
    }
  }, 60_000);
});
