import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCommand, type RunResult } from '@orqestria/providers';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

type RunOptions = Parameters<typeof import('@orqestria/providers').runProcess>[2];

/**
 * The person's test command is recorded instead of run: what matters here is what the orchestrator
 * and the integration hand the process layer. Every other program (git) runs for real.
 */
const recorder = vi.hoisted(() => ({ binary: '', calls: [] as Array<{ args: string[]; options: RunOptions }> }));
vi.mock('@orqestria/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@orqestria/providers')>();
  return {
    ...actual,
    runProcess: async (binary: string, args: string[], options: RunOptions): Promise<RunResult> => {
      // On macOS and Linux the command arrives inside the run's sandbox wrapper, as that program's argument.
      const at = binary === recorder.binary ? -1 : args.indexOf(recorder.binary);
      if (!recorder.binary || (binary !== recorder.binary && at < 0)) return actual.runProcess(binary, args, options);
      recorder.calls.push({ args: args.slice(at + 1), options });
      return { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: 'BUILD SUCCESSFUL', stderr: '', truncated: false };
    },
  };
});

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  recorder.binary = '';
  recorder.calls.splice(0);
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  return { answer: `${req.phase} done` };
};

/** cmd.exe's caret escaping of its metacharacters (process.ts, CMD_META). */
const caret = (text: string) => text.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');

describe("the person's test command", () => {
  it('may be a batch file on Windows (gradlew.bat, mvn.cmd, flutter.bat): it runs through cmd.exe with every argument escaped, in the tests phase and at integration', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }) });
    runtimes.push(rt);
    const bat = join(dir, 'gradlew.bat');
    writeFileSync(bat, '@echo off\r\njava -jar gradle\\wrapper\\gradle-wrapper.jar %*\r\n');
    // Executable, so the program check of macOS and Linux finds it (Windows needs no mode).
    chmodSync(bat, 0o755);
    recorder.binary = bat;
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { testCommand: [bat, 'test', 'a b', 'x&y'] } }, 'test');
    for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
      rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
    }

    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Feature' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');

    // Once in the tests phase (in the task's worktree), once on the merge result.
    expect(recorder.calls.map((c) => (c.options.cwd.includes('_integration') ? 'integration' : 'tests phase'))).toEqual(['tests phase', 'integration']);
    for (const { args, options } of recorder.calls) {
      expect(args).toEqual(['test', 'a b', 'x&y']);
      // What the process layer makes of it on Windows.
      expect(await resolveCommand(bat, args, { ...options, platform: 'win32', env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe' } })).toStrictEqual({
        file: 'C:\\Windows\\system32\\cmd.exe',
        args: ['/d', '/s', '/c', `"${caret(bat)} ^"test^" ^"a^ b^" ^"x^&y^""`],
        windowsVerbatimArguments: true,
      });
    }
  });
});
