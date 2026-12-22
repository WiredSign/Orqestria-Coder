import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
let previousHome: string | undefined;
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (previousHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousHome;
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const cooperative = (lead?: ScriptFn): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (lead) return lead(req);
  return { answer: req.mode === 'workspace_write' ? 'LEAD-SELF-SUMMARY: changed files' : `# ${req.phase}\n\nContent.` };
};

async function setup(script: ScriptFn) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }), arenaProtocol: 'fixture' });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  const team: Array<Partial<Agent> & { name: string; provider: Agent['provider'] }> = [
    { name: 'Leo', role: 'Backend developer, developer', provider: 'claude-code' },
    { name: 'Orion', role: 'Software architect and planner', provider: 'claude-code' },
  ];
  for (const a of team) rt.agents.create({ role: 'Engineer', ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
  return { rt, project };
}

/** A process group that is not running: the CLI had started and went with the runtime. */
const GONE_PGID = 2_000_000_000;

describe('a run a restart cut off', () => {
  it('goes on in its session without spending the allowance again, even at its last run', async () => {
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => { reached = r; });
    const { rt, project } = await setup(cooperative((req) => {
      if (req.phase !== 'implementation') return { answer: 'done' };
      req.onSpawn?.(GONE_PGID);
      reached();
      return new Promise(() => {});
    }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    const started = await rt.orchestrator.start(item.id, 't');
    await reachedP;
    const execution = rt.orchestrator.executions(started.id).find((e) => e.state === 'running')!;
    const spent = rt.orchestrator.getRun(started.id).executionCount;
    // The cut-off run was the last one the allowance had.
    rt.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ ...rt.orchestrator.getRun(started.id).budget, maxExecutions: spent }), started.id);
    // Its CLI's own session file: only local commands, so it can go on in that session.
    const wt = rt.worktrees.forWorkItem(item.id)!.path;
    const folder = join(dir!, 'cli-home', 'projects', wt.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'sess-cut-b.jsonl'), [{ type: 'queue-operation', timestamp: execution.startedAt },
      { type: 'assistant', timestamp: execution.startedAt, message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'npm test' } }] } }]
      .map((l) => JSON.stringify(l)).join('\n'));
    previousHome = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir!, 'cli-home');

    let continued!: () => void;
    const continuedP = new Promise<void>((r) => { continued = r; });
    const again: Array<string | undefined> = [];
    const rt2 = makeRuntime(dir!, {}, { backend: new ScriptedBackend({ script: cooperative((req) => {
      if (req.phase !== 'implementation') return { answer: 'done' };
      again.push(req.resumeSessionId);
      continued();
      return new Promise(() => {});
    }) }), arenaProtocol: 'fixture' });
    runtimes.push(rt2);
    rt2.orchestrator.recover();
    // Without its own allowance the run would stop for a person instead (budget_used).
    await Promise.race([continuedP, rt2.orchestrator.waitForIdle()]);
    expect(rt2.orchestrator.getRun(started.id).blockedDetail).toBeFalsy();
    expect(again).toEqual(['sess-cut-b']);
    const run = rt2.orchestrator.getRun(started.id);
    expect(run.state).toBe('active');
    // The interrupted run and its continuation are one run of the allowance.
    expect(run.executionCount).toBe(spent);
    expect(rt2.orchestrator.executions(run.id).filter((e) => e.state === 'running')).toHaveLength(1);
  });
});
