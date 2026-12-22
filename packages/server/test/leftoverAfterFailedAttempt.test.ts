import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const pids: number[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A background server the way an agent's shell leaves one (`nohup devserver &`): its own session, no terminal, in the worktree. */
async function leaveServer(cwd: string): Promise<number> {
  const shell = spawn('sh', ['-c', `"${process.execPath}" -e "setInterval(()=>{},1000)" >/dev/null 2>&1 & echo $!`], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  shell.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  await new Promise((resolve) => shell.on('close', resolve));
  const pid = Number(out.trim());
  pids.push(pid);
  return pid;
}

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const cooperative = (lead?: ScriptFn): ScriptFn => async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (lead) return lead(req);
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase}\n\nContent.` };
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

const stoppedEvents = (rt: Runtime, projectId: string, workItemId: string) => rt.events.readAfter({ projectId, limit: 5000 })
  .filter((e) => e.type === 'worktree.processes_stopped' && e.payload.workItemId === workItemId);

/** A process group that is not running: the CLI had started and went with the runtime. */
const GONE_PGID = 2_000_000_000;

// Detached POSIX shells and cwd discovery are not Windows process-tree cleanup.
describe.skipIf(process.platform === 'win32')('what a failed attempt leaves running', () => {
  it('is stopped before the next run of the step starts in the same worktree', async () => {
    let server = 0;
    const seenByNext: boolean[] = [];
    const { rt, project } = await setup(cooperative(async (req) => {
      if (req.phase !== 'implementation') return { answer: 'done' };
      if (!server) {
        server = await leaveServer(req.cwd);
        // The CLI ran, left its server behind and failed; it called nothing beyond this machine.
        return { ok: false, processStarted: true, reachedOutside: false, errorClass: 'unknown', log: 'crashed' };
      }
      seenByNext.push(alive(server));
      writeFileSync(join(req.cwd, 'implementation.txt'), 'done\n');
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    expect(server).toBeGreaterThan(0);
    expect(alive(server)).toBe(false);
    expect(seenByNext.length).toBeGreaterThan(0);
    expect(seenByNext[0]).toBe(false);
    const failed = rt.orchestrator.executions(rt.orchestrator.latestRun(item.id)!.id).find((e) => e.state === 'failed')!;
    expect(stoppedEvents(rt, project.id, item.id).some((e) => e.payload.executionId === failed.id
      && (e.payload.processes as Array<{ pid: number }>).some((p) => p.pid === server))).toBe(true);
  }, 30_000);

  it('is stopped after a restart cut the attempt off, before it runs again', async () => {
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => { reached = r; });
    let server = 0;
    const { rt, project } = await setup(cooperative(async (req) => {
      if (req.phase !== 'implementation') return { answer: 'done' };
      req.onSpawn?.(GONE_PGID);
      server = await leaveServer(req.cwd);
      reached();
      return new Promise(() => {});
    }));
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'x' }, 't');
    await rt.orchestrator.start(item.id, 't');
    await reachedP;
    const rt2 = makeRuntime(dir!, {}, { backend: new ScriptedBackend({ script: cooperative() }), arenaProtocol: 'fixture' });
    runtimes.push(rt2);
    const { orphansStopped } = rt2.orchestrator.recover();
    await orphansStopped;
    expect(alive(server)).toBe(false);
    expect(stoppedEvents(rt2, project.id, item.id).some((e) => (e.payload.processes as Array<{ pid: number }>).some((p) => p.pid === server))).toBe(true);
  }, 30_000);
});
