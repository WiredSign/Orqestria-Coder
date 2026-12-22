import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeAgentIsolation } from '@orqestria/providers';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { dashboard } from '../src/board.ts';
import { BASE_REPAIR_MARKER } from '../src/baseCheck.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  return { answer: `${req.phase} done` };
};

async function setup(script: ScriptFn = writer, settings?: Record<string, unknown>) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, ...(settings ? { settings } : {}) }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, backend, project, repo };
}

async function finishedItem(rt: Runtime, projectId: string, title = 'Feature') {
  const item = rt.workItems.create({ projectId, type: 'subtask', title }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

describe('Integration', () => {
  it('treats refused confinement as a failed test instead of an absent test executable', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    const { rt, project } = await setup(writer, { testCommand: [process.execPath, '-e', 'process.exit(0)'] });
    const item = await finishedItem(rt, project.id);
    writeFileSync(rt.config.tokenPath, 'fixture-owner');
    const alias = join(dir!, 'unsafe-authority-alias'); linkSync(rt.config.tokenPath, alias);
    expect((await rt.integration.integrate(item.id, 'owner')).state).toBe('tests_failed');
    const next = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Refused isolation' }, 'owner');
    await rt.orchestrator.start(next.id, 'owner'); await rt.orchestrator.waitForIdle();
    const outcomes = rt.events.readAfter({ projectId: project.id, limit: 5000 }).filter(event => event.type === 'tests.finished' && event.payload.workItemId === next.id);
    expect(outcomes.length).toBeGreaterThan(0); expect(outcomes.every(event => event.payload.result === 'failed')).toBe(true);
    expect(rt.workItems.get(next.id).state).not.toBe('done'); unlinkSync(alias);
  });

  it('keeps agent-written automatic and integration tests outside owner file authority', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    let authority: string[] = [];
    const { rt, project } = await setup(async (req) => {
      if (req.role === 'reviewer') return { answer: APPROVE };
      if (req.phase === 'implementation') {
        writeFileSync(join(req.cwd, 'authority-test.cjs'), `const fs=require('node:fs');\nfor(const path of ${JSON.stringify(authority)}){try{fs.readFileSync(path);console.log('EXPOSED');process.exit(1)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}}\nconsole.log('authority_denied');\n`);
      } else if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'done\n');
      return { answer: 'done' };
    }, { testCommand: [process.execPath, 'authority-test.cjs'] });
    writeFileSync(rt.config.tokenPath, 'fake-automatic-test-owner-token');
    authority = [rt.config.tokenPath, rt.config.dbPath];
    const item = await finishedItem(rt, project.id);
    const reports = rt.db.prepare("SELECT content FROM artifacts WHERE project_id = ? AND kind = 'test_report'").all(project.id) as { content: string }[];
    expect(reports).toHaveLength(1); expect(reports[0]!.content).toContain('authority_denied');
    expect(reports[0]!.content).not.toContain('fake-automatic-test-owner-token');
    expect((await rt.integration.integrate(item.id, 'owner')).state).toBe('completed');
  });

  it('merges into the checked-out default branch by fast-forward when the checkout is clean', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result).toMatchObject({ state: 'completed', details: { method: 'fast-forward of the checked-out branch' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
    expect(existsSync(join(repo, 'implementation.txt'))).toBe(true);
    expect(await gitText(repo, ['log', '-1', '--format=%an %s'])).toBe('Orqestria Integrate: Feature');
    const wt = rt.worktrees.forWorkItem(item.id)!;
    expect((await rt.worktrees.status(wt.id)).unmerged).toBe(0);
    expect((await rt.worktrees.remove(wt.id, { actor: 'gabor' })).status).toBe('removed');
    expect(await rt.integration.integrate(item.id, 'gabor').catch((e) => e.code)).toBe('conflict');
  });

  it('never touches uncommitted changes to a file the merge changes; keeps the merge on a branch', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    const before = await gitText(repo, ['rev-parse', 'main']);
    writeFileSync(join(repo, 'README.md'), '# my unsaved work\n');
    await git(repo, ['add', 'README.md']);
    writeFileSync(join(repo, 'README.md'), '# my unsaved work, staged and edited\n');
    const touched = (await gitText(repo, ['diff', '--name-only', before, (await gitText(repo, ['rev-parse', rt.worktrees.forWorkItem(item.id)!.branch]))])).split('\n').filter(Boolean);
    const overlap = touched[0]!;
    writeFileSync(join(repo, overlap), 'my unsaved version\n');
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('checkout_dirty');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
    expect(readFileSync(join(repo, overlap), 'utf8')).toBe('my unsaved version\n');
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# my unsaved work, staged and edited\n');
    const kept = result.details.keptOnBranch as string;
    expect(await gitText(repo, ['rev-parse', kept])).toBe(result.mergeSha);
  });

  it('merges past a person’s uncommitted changes to other files and leaves them as they are', async () => {
    // Orqestria Finance 2026-12-15: two days of a person's unrelated edits in the checkout held every merge of the project.
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    writeFileSync(join(repo, 'README.md'), '# my unsaved work\n');
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result).toMatchObject({ state: 'completed', details: { method: 'fast-forward of the checked-out branch' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# my unsaved work\n');
    expect(await gitText(repo, ['status', '--porcelain', '--untracked-files=no'])).toBe('M README.md');
  });

  it('reports conflicts and leaves the default branch alone', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    writeFileSync(join(repo, 'implementation.txt'), 'someone else\n');
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=u', '-c', 'user.email=u@localhost', 'commit', '-qm', 'conflicting']);
    const before = await gitText(repo, ['rev-parse', 'main']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result).toMatchObject({ state: 'conflict', details: { files: ['implementation.txt'] } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
    expect(await gitText(repo, ['status', '--porcelain'])).toBe('');
  });

  it('creates its integration worktree without running repository hooks (a post-checkout hook planted in the repository)', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    const marker = join(dir!, 'hook-ran');
    // Forward slashes: Git for Windows runs the hook with its own sh.
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    expect(existsSync(marker)).toBe(false);
    // The hook does run when nothing turns it off.
    await git(repo, ['worktree', 'add', '--quiet', '--detach', join(dir!, 'plain'), 'HEAD'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('runs the regression tests on the merge result and stops when they fail', async () => {
    const { rt, project, repo } = await setup(writer, { testCommand: [process.execPath, '-e', "process.exit(process.cwd().includes('_integration') ? 1 : 0)"] });
    const item = await finishedItem(rt, project.id);
    const before = await gitText(repo, ['rev-parse', 'main']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('tests_failed');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
    expect(existsSync(join(rt.config.worktreeRoot, project.id, `_integration-${item.id}`))).toBe(false);
  });

  it('merges when the merge fails its check only as the default branch itself already does', async () => {
    const { rt, project, repo } = await setup(writer, { testCommand: [process.execPath, '-e', 'if(require("fs").existsSync("broken.txt")){console.error("lib/a.rb:7: undefined method `total`");process.exit(1)}'] });
    const item = await finishedItem(rt, project.id);
    // The default branch broke after the task was checked: every merge into it fails the same way.
    writeFileSync(join(repo, 'broken.txt'), 'x\n');
    await git(repo, ['add', 'broken.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'break main']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('completed');
    expect(result.details.tests).toMatchObject({ result: 'inherited', base: { verdict: 'same', failing: [expect.stringContaining('undefined method')] } });
  });

  // A Ruby service whose suite needs a socket the machine does not allow, and whose default branch broke a method:
  // `fixed` names the file a repair must add to remove the method's failure.
  const repairCheck = (fixed: string) => 'const fs=require("fs");if(!fs.existsSync("broken.txt"))process.exit(0);'
    + `if(!fs.existsSync("${fixed}"))console.error("lib/a.rb:7: undefined method \`total\`");`
    + 'console.error("spec/socket_spec.rb:3: bind: operation not permitted");process.exit(1)';
  async function repairThenBreakMain(fixed: string) {
    const { rt, project, repo } = await setup(writer, { testCommand: [process.execPath, '-e', repairCheck(fixed)] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Repair the default branch', description: `Repair what the default branch fails\n\n${BASE_REPAIR_MARKER}` }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor'); await rt.orchestrator.waitForIdle();
    writeFileSync(join(repo, 'broken.txt'), 'x\n');
    await git(repo, ['add', 'broken.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'break main']);
    return { rt, item, repo };
  }

  it('merges a repair of the default branch that removes some of its failures and adds none', async () => {
    // Orqestria Finance (2026-12-15): the repair fixed the typecheck the default branch failed, but the suite still failed
    // on tests this machine's sandbox refuses; a repair's merge had to pass in full, so the fix never reached main.
    const { rt, item, repo } = await repairThenBreakMain('implementation.txt');
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('completed');
    expect(result.details.tests).toMatchObject({ result: 'inherited', base: { verdict: 'fewer' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
  });

  it('merges a repair whose suite now gets past the part the default branch stopped on, and records the part the default branch never ran', async () => {
    // Orqestria Finance (2026-12-15): `npm test --workspaces` stops at the first failing package. The default branch
    // stopped in the server package; the repair fixed it, so its merge ran on into the UI package and stopped on a UI
    // failure the default branch also has but never reached. Comparing the two outputs called that failure the repair's.
    // A field far from that case: a Python service whose runner stops at the first failing module.
    const check = 'const fs=require("fs");if(!fs.existsSync("broken.txt"))process.exit(0);'
      + 'if(!fs.existsSync("implementation.txt")){console.error("FAILED billing/test_totals.py::test_total - KeyError: total");process.exit(1)}'
      + 'console.error("FAILED reports/test_export.py::test_pdf");console.error("OSError: no fonts on this machine");process.exit(1)';
    const { rt, project, repo } = await setup(writer, { testCommand: [process.execPath, '-e', check] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Repair the default branch', description: `Repair what the default branch fails\n\n${BASE_REPAIR_MARKER}` }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor'); await rt.orchestrator.waitForIdle();
    writeFileSync(join(repo, 'broken.txt'), 'x\n');
    await git(repo, ['add', 'broken.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'break main']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('completed');
    expect(result.details.tests).toMatchObject({ result: 'inherited', unreached: expect.arrayContaining([expect.stringContaining('reports/test_export.py')]) });
  });

  it('keeps out a repair of the default branch whose merge fails exactly as the default branch does', async () => {
    const { rt, item, repo } = await repairThenBreakMain('nothing-adds-this.txt');
    const before = await gitText(repo, ['rev-parse', 'main']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('tests_failed');
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(before);
  });

  it('updates the ref atomically when the default branch is not checked out', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    await git(repo, ['checkout', '-q', '-b', 'side']);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result).toMatchObject({ state: 'completed', details: { method: 'ref update' } });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(result.mergeSha);
  });

  it('refuses items that are not done', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await expect(rt.integration.integrate(item.id, 't')).rejects.toMatchObject({ code: 'conflict' });
  });
});

/** A lead that waits until released or aborted, to act while it runs. */
function gatedLead() {
  let release!: () => void;
  let gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  let startedP = new Promise<void>((r) => { started = r; });
  const prompts: string[] = [];
  const script: ScriptFn = async (req: ExecutionRequest) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    // The answer to the person in the task's thread (taskReply.ts) is not the lead's run.
    if (req.phase === 'chat') return { answer: 'Noted.' };
    prompts.push(req.prompt);
    started();
    await Promise.race([gate, new Promise((r) => req.signal.addEventListener('abort', r))]);
    if (req.signal.aborted) return { ok: false, cancelled: true };
    if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
    return { answer: 'done' };
  };
  return {
    script,
    prompts,
    waitStarted: () => startedP,
    release: () => release(),
    rearm: () => {
      gate = new Promise<void>((r) => { release = r; });
      startedP = new Promise<void>((r) => { started = r; });
    },
  };
}

describe('Task conversation', () => {
  it('a change request invalidates the running attempt and restarts the phase with it', async () => {
    const lead = gatedLead();
    const { rt, project } = await setup(lead.script);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await lead.waitStarted();
    lead.rearm();
    const { effect } = rt.conversation.post(item.id, { kind: 'change_request', body: 'Use the existing HTTP client' }, 'gabor');
    expect(effect).toBe('the current phase restarted with your change');
    await lead.waitStarted();
    lead.release();
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    const impl = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation');
    expect(impl.map((a) => a.state)).toEqual(['revision_requested', 'complete']);
    expect(impl[0]!.outcome).toBe('invalidated by a change request');
    expect(lead.prompts[1]).toContain('Use the existing HTTP client');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('a stop pauses the run; the instruction reaches the agent on resume, as do comments', async () => {
    const lead = gatedLead();
    const { rt, project } = await setup(lead.script);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await lead.waitStarted();
    const { effect } = rt.conversation.post(item.id, { kind: 'stop', body: 'Do not touch the database schema' }, 'gabor');
    expect(effect).toContain('paused');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('paused');
    rt.conversation.post(item.id, { kind: 'comment', body: 'FYI the API is versioned under /v2' }, 'gabor');
    lead.rearm();
    rt.orchestrator.resume(item.id, 'gabor');
    await lead.waitStarted();
    lead.release();
    await rt.orchestrator.waitForIdle();
    const resumedPrompt = lead.prompts[1]!;
    expect(resumedPrompt).toContain('Instruction given when stopping the run: Do not touch the database schema');
    expect(resumedPrompt).toContain('FYI the API is versioned under /v2');
    const timeline = rt.conversation.timeline(item.id);
    const kinds = new Set(timeline.map((e) => e.kind));
    for (const k of ['stop', 'comment', 'lead', 'review', 'milestone']) expect(kinds.has(k as never)).toBe(true);
    expect(timeline.map((e) => e.at)).toEqual([...timeline.map((e) => e.at)].sort());
  });

  it('a change request on a waiting approval answers it', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x', approvalPhases: ['implementation'] }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const { effect } = rt.conversation.post(item.id, { kind: 'change_request', body: 'Rename the file' }, 'gabor');
    expect(effect).toContain('request changes');
    expect(rt.orchestrator.approvals(project.id, 'changes_requested')).toHaveLength(1);
  });
});

describe('Git timeline and dashboard', () => {
  it('lists task-branch commits with actors and serves per-commit diffs only for them', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id);
    const wt = rt.worktrees.forWorkItem(item.id)!;
    const commits = await rt.worktrees.commits(wt.id);
    // The small workflow documents within implementation, so the branch has one phase commit.
    expect(commits.map((c) => c.subject)).toEqual(['Implementation: Feature (attempt 1)']);
    expect(commits[0]).toMatchObject({ actor: 'Leo', files: 1, insertions: 1, author: 'Orqestria' });
    const diff = await rt.worktrees.commitDiff(wt.id, commits[0]!.sha);
    expect(diff.patch).toContain('+implementation');
    const foreign = await gitText(repo, ['rev-parse', 'HEAD']);
    await expect(rt.worktrees.commitDiff(wt.id, foreign)).rejects.toMatchObject({ code: 'not_found' });
    await expect(rt.worktrees.commitDiff(wt.id, 'HEAD~1')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('summarizes projects, agents, pending approvals, reported quota and recent activity', async () => {
    const { rt, project } = await setup();
    await finishedItem(rt, project.id, 'One');
    const gated = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gate', approvalPhases: ['implementation'] }, 't');
    await rt.orchestrator.start(gated.id, 't');
    await rt.orchestrator.waitForIdle();
    rt.monitor.recordQuota([{ provider: 'claude-code', window: 'five_hour', usedPercent: 3, source: 'claude stream-json rate_limit_event', observedAt: '2026-10-16T00:42:18.878Z' }], null);
    const d = dashboard(rt) as { projects: Array<Record<string, unknown>>; agents: Array<Record<string, unknown>>; approvals: Array<Record<string, unknown>>; quota: Array<Record<string, unknown>>; recent: unknown[] };
    expect(d.projects[0]).toMatchObject({ name: 'repo', doneCount: 1, waitingApprovalCount: 1, pendingApprovals: 1, total: 2 });
    expect(d.agents.map((a) => a.name).sort()).toEqual(['Leo', 'Maya', 'Nova']);
    expect(d.approvals[0]).toMatchObject({ title: 'Gate', phase: 'Implementation' });
    expect(d.quota).toEqual([expect.objectContaining({ window: 'five_hour', usedPercent: 3, source: 'claude stream-json rate_limit_event' })]);
    expect(d.recent.length).toBeGreaterThan(5);
  });
});
