/**
 * A run's image token must reach that run only. An agy run has it in its environment, so its shell has it,
 * and an Orqestria started from that shell (the server, or any `orqestria` command, such as the internal MCP
 * server a CLI starts) would hand it to every CLI it runs. Orqestria takes both variables out of its own
 * environment as it starts. The processes here are real; a preloaded module writes what is left at exit.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetRunVariables } from '../src/images/tools.ts';
import { cleanup, scratchDir } from './helpers.ts';

const SERVER = join(import.meta.dirname, '..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanup(dir);
});

const RUN = { ORQESTRIA_IMAGES_URL: 'http://127.0.0.1:4317/api/mcp/images', ORQESTRIA_IMAGES_TOKEN: 'run-token-SENTINEL-inherited' };

/** Starts `node <entry> …args` from packages/server with a run's variables, and returns what was left of them when it exited. */
async function leftAtExit(entry: string, args: string[], options: { env?: Record<string, string>; stopWhen?: RegExp } = {}): Promise<Record<string, string | null>> {
  const dir = scratchDir();
  dirs.push(dir);
  const out = join(dir, 'env.json');
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, [
    "import { writeFileSync } from 'node:fs';",
    'const out = process.env.ENV_OUT;',
    "process.on('exit', () => writeFileSync(out, JSON.stringify({ url: process.env.ORQESTRIA_IMAGES_URL ?? null, token: process.env.ORQESTRIA_IMAGES_TOKEN ?? null })));",
  ].join('\n'));
  const child = spawn(process.execPath, ['--import', preload, entry, ...args], {
    cwd: SERVER,
    env: { ...process.env, ...RUN, ENV_OUT: out, ORQESTRIA_HOME: join(dir, 'home'), ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  if (options.stopWhen) {
    await vi.waitFor(() => expect(stdout).toMatch(options.stopWhen!), { timeout: 30_000 });
    child.kill('SIGTERM');
  }
  expect(await exited).toBe(0);
  return JSON.parse(readFileSync(out, 'utf8')) as Record<string, string | null>;
}

describe("a run's variables in Orqestria's own environment", () => {
  it('are taken out, and nothing else', () => {
    const env: NodeJS.ProcessEnv = { ...RUN, ORQESTRIA_MEDIA_TOKEN: 'media-run-only', PATH: '/usr/bin', ORQESTRIA_HOME: '/data' };
    forgetRunVariables(env);
    expect(env).toEqual({ PATH: '/usr/bin', ORQESTRIA_HOME: '/data' });
  });

  it('are gone from an orqestria command started in an agy run', async () => {
    expect(await leftAtExit('src/cli.ts', ['version'])).toEqual({ url: null, token: null });
  });

  it('are gone from the server started in an agy run', async () => {
    const left = await leftAtExit('src/main.ts', [], { env: { ORQESTRIA_PORT: '0', ORQESTRIA_BACKEND: 'scripted' }, stopWhen: /listening on/ });
    expect(left).toEqual({ url: null, token: null });
  }, 60_000);
});
