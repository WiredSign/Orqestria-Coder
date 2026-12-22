import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { antigravity, listMcp, listModels, probe, probeQuota, smokeTest, type RunResult } from '../src/index.ts';

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const answer = (stdout: string): RunResult => ({ exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1, timedOut: false, cancelled: false, truncated: false });

it('routes every host Antigravity command through the injected boundary while keeping the existing parsers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-probe-runner-')); dirs.push(dir);
  // On Windows a program on PATH is found by its PATHEXT extension.
  await writeFile(join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy'), 'not executable code', { mode: 0o700 }); vi.stubEnv('PATH', dir);
  const run = vi.fn(async (_binary: string, args: string[]) => {
    if (args[0] === '--version') return answer('agy 1.4.2');
    if (args[0] === 'models') return answer('gemini-test\tGemini test');
    if (args[0] === 'mcp') return answer('NAME       TYPE   STATUS   COMMAND/URL\nserver     stdio  enabled  node bridge.js');
    if (args[1] === '/usage') return answer(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.5 }] }] } } }));
    return answer(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } }));
  });
  expect((await probe(antigravity, dir, { run })).auth.state).toBe('logged_in');
  expect((await listModels(antigravity, dir, { run })).models).toEqual(['gemini-test']);
  expect((await listMcp(antigravity, dir, { run })).servers[0]?.name).toBe('server');
  expect((await probeQuota('antigravity', { cwd: dir, models: ['gemini-test'], run }))[0]?.usedPercent).toBe(50);
  expect((await smokeTest(antigravity, { cwd: dir, run })).ok).toBe(true);
  expect(run.mock.calls.map(([, args]) => args[0])).toEqual(['--version', 'models', 'models', 'mcp', '-p', '-p']);
});
