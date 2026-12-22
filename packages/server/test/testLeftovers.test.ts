import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

// A check that leaves a build cache behind, as many test runners do (Python bytecode, coverage, bundler caches).
const CHECK = "const fs=require('node:fs');require('node:assert').match(fs.readFileSync('invoice.txt','utf8'),/total 42/);fs.mkdirSync('.build-cache/run',{recursive:true});fs.writeFileSync('.build-cache/run/index.bin','x')";

async function done(options: { rejectFirst?: boolean; agentCache?: boolean; check?: string } = {}) {
  const dir = scratchDir();
  let reviews = 0;
  const backend = new ScriptedBackend({ script: (req) => {
    if (req.role === 'reviewer' && options.rejectFirst && ++reviews === 1) return { answer: JSON.stringify({ verdict: 'changes_requested', summary: 'Say the currency',
      verified: [], findings: [{ severity: 'major', criterion: 1, location: 'invoice.txt:1', evidence: 'The total has no currency', fix: 'Name the currency' }] }) };
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'The invoice total is 42', findings: [], verified: [1] }) };
    writeFileSync(join(req.cwd, 'invoice.txt'), 'total 42\n');
    // The agent ran the check itself, and its cache was committed with the work.
    if (options.agentCache) { mkdirSync(join(req.cwd, '.agent-cache'), { recursive: true }); writeFileSync(join(req.cwd, '.agent-cache', 'index.bin'), `\0${req.cwd}`); }
    return { answer: 'The invoice shows its total.' };
  } });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: ['node', '-e', options.check ?? CHECK] } }, 'test');
  const lead = rt.agents.create({ name: 'Biller', role: 'Developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
  rt.agents.create({ name: 'Auditor', role: 'Code reviewer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', template: 'dynamic', title: 'Invoice total', description: 'Write the invoice total to invoice.txt',
    acceptance: ['The invoice shows a total of 42'], acceptanceChecks: [[{ kind: 'test' }, { kind: 'review' }]], preferredLeadAgentId: lead.id, runPolicy: { weight: 'normal' } }, 'test');
  await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle(); await rt.chat.idle(); await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return { rt, item, worktree: rt.worktrees.forWorkItem(item.id)! };
}

describe('files a check leaves behind', () => {
  it('do not stop the merge of finished work', async () => {
    const { rt, item, worktree } = await done();
    expect((await rt.worktrees.status(worktree.id)).changes.map((change) => change.path)).toContain('.build-cache/run/index.bin');
    // The merge goes through beside the check's cache, and the work is on the default branch.
    await rt.integration.integrate(item.id, 'test');
    const project = rt.projects.get(item.projectId);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync('git', ['show', `${project.defaultBranch}:invoice.txt`], { cwd: project.repoPath }).toString()).toContain('total 42');
  });

  it('do not stop it when an earlier attempt\'s check left them and a later one found them there', async () => {
    const { rt, item, worktree } = await done({ rejectFirst: true });
    expect((await rt.worktrees.status(worktree.id)).changes.map((change) => change.path)).toContain('.build-cache/run/index.bin');
    await rt.integration.integrate(item.id, 'test');
    const project = rt.projects.get(item.projectId);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync('git', ['show', `${project.defaultBranch}:invoice.txt`], { cwd: project.repoPath }).toString()).toContain('total 42');
    // The second attempt's commit did not take the cache for the work.
    expect(execFileSync('git', ['ls-tree', '-r', '--name-only', project.defaultBranch], { cwd: project.repoPath }).toString()).not.toContain('.build-cache');
  });

  it('do not stop it when the work committed a cache the check rewrites in another folder', async () => {
    // Like bytecode that records where it was built: in the merge's own folder the check writes it anew.
    const check = `${CHECK};fs.mkdirSync('.agent-cache',{recursive:true});fs.writeFileSync('.agent-cache/index.bin','\\0'+process.cwd())`;
    const { rt, item } = await done({ agentCache: true, check });
    // The merge that follows finished work, or this one when that did not run, takes the work without the cache.
    await rt.integration.integrate(item.id, 'test');
    const project = rt.projects.get(item.projectId);
    const { execFileSync } = await import('node:child_process');
    expect(execFileSync('git', ['show', `${project.defaultBranch}:invoice.txt`], { cwd: project.repoPath }).toString()).toContain('total 42');
    expect(execFileSync('git', ['ls-tree', '-r', '--name-only', project.defaultBranch], { cwd: project.repoPath }).toString()).not.toContain('.agent-cache');
  });

  it('still stop it when the check rewrites a file that was there before the task', async () => {
    // Only in another folder than the task's own, as the cache above, so the task's own check passes.
    const check = `${CHECK};if(fs.readFileSync('.agent-cache/index.bin','utf8').slice(1)!==process.cwd())fs.writeFileSync('README.md',process.cwd())`;
    const { rt, item } = await done({ agentCache: true, check });
    const result = await rt.integration.integrate(item.id, 'test');
    expect(result.state).toBe('tests_failed');
  });

  it('still stop it when the check rewrites text the task added', async () => {
    const check = `${CHECK};if(fs.readFileSync('.agent-cache/index.bin','utf8').slice(1)!==process.cwd())fs.writeFileSync('invoice.txt','total 42 '+process.cwd())`;
    const { rt, item } = await done({ agentCache: true, check });
    const result = await rt.integration.integrate(item.id, 'test');
    expect(result).toMatchObject({ state: 'tests_failed', details: { reason: 'test_modified_tracked_files', paths: ['invoice.txt'] } });
  });

  it('still stop it when the work left anything else uncommitted', async () => {
    const { rt, item, worktree } = await done();
    writeFileSync(join(worktree.path, 'draft-notes.md'), 'unfinished\n');
    await expect(rt.integration.integrate(item.id, 'test')).rejects.toMatchObject({ code: 'conflict' });
  });
});
