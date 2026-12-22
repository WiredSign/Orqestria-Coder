import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup } from './helpers.ts';
import { approve, item, run, setup } from './evidenceHelpers.ts';

const open: Array<{ rt: Runtime; dir: string }> = [];
const pids: number[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const { rt, dir } of open.splice(0)) { rt.close(); cleanup(dir); }
});

/** A background server the way an agent's shell leaves one: its own session, no terminal, working in the worktree. */
async function leaveServer(cwd: string): Promise<number> {
  const shell = spawn('sh', ['-c', `"${process.execPath}" -e "setInterval(()=>{},1000)" >/dev/null 2>&1 & echo $!`], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  shell.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
  await new Promise((resolve) => shell.on('close', resolve));
  return Number(out.trim());
}

describe('what a lead leaves running', () => {
  // Detached POSIX shells and cwd discovery are not Windows process-tree cleanup.
  it.skipIf(process.platform === 'win32')('is stopped once the lead’s change is in, before the reviewers start', async () => {
    // ugyfelkapu-letolto: every round of a design task started another preview server, 13 ran on at once.
    const seenByReviewer: boolean[] = [];
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') {
        seenByReviewer.push(pids.some(alive));
        return { answer: approve() };
      }
      writeFileSync(join(req.cwd, 'screen.txt'), 'sketch\n');
      pids.push(await leaveServer(req.cwd));
      return { answer: 'LEAD-SELF-SUMMARY: changed files' };
    };
    const made = await setup(script);
    open.push(made);
    const { rt, project } = made;
    const work = item(rt, project.id, [{ type: 'implementation' }], ['The sketch exists']);
    await run(rt, work.id);
    expect(pids.length).toBeGreaterThan(0);
    expect(seenByReviewer.length).toBeGreaterThan(0);
    expect(seenByReviewer.every((running) => !running)).toBe(true);
    expect(rt.events.readAfter({ projectId: project.id, limit: 5000 })
      .some((e) => e.type === 'worktree.processes_stopped' && e.payload.workItemId === work.id)).toBe(true);
  }, 20_000);
});
