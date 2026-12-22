import { link, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitConfigWritePaths } from '../src/gitConfigProtection.ts';
import { isolateAgentCommand, probeAgentIsolation } from '../src/isolation.ts';
import { runProcess } from '../src/process.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orq-git-config-protection-'))); dirs.push(root);
  const home = join(root, 'home'); const cwd = join(root, 'repo'); const runtime = join(root, 'runtime');
  for (const path of [home, cwd, runtime, join(cwd, 'policies')]) await mkdir(path, { recursive: true });
  const env = { ...process.env, HOME: home };
  const git = async (args: string[], at = cwd) => {
    const result = await runProcess('git', args, { cwd: at, env, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0); return result;
  };
  await git(['init', '-q']);
  const active = join(cwd, 'policies', 'active.cfg'); const inactive = join(cwd, 'policies', 'inactive.cfg');
  const future = join(cwd, 'policies', 'future.cfg'); const ownerFuture = join(home, 'future.cfg');
  await writeFile(active, '[filter "known"]\n clean = cat\n');
  await writeFile(inactive, '[include]\n path = future.cfg\n[includeIf "onbranch:also-inactive"]\n path = ~/future.cfg\n');
  await git(['config', 'include.path', '../policies/active.cfg']);
  await git(['config', 'includeIf.onbranch:never-active.path', '../policies/inactive.cfg']);
  return { root, home, cwd, runtime, env, git, active, inactive, future, ownerFuture };
}

describe('Git configuration write protection', () => {
  it('finds active origins, inactive nested includes and missing targets from a subdirectory', async () => {
    const f = await fixture(); await mkdir(join(f.cwd, 'src'));
    expect(await gitConfigWritePaths(join(f.cwd, 'src'), f.home)).toEqual(expect.arrayContaining([
      join(f.cwd, '.git', 'config'), f.active, f.inactive, f.future, f.ownerFuture,
    ]));
  });

  it('includes configuration from existing embedded repositories and their inactive targets', async () => {
    const f = await fixture(); const embedded = join(f.cwd, 'outer', 'embedded');
    await mkdir(embedded, { recursive: true }); await f.git(['init', '-q'], embedded);
    await writeFile(join(embedded, 'data.txt'), 'data');
    await f.git(['add', 'data.txt'], embedded);
    await f.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'initial'], embedded);
    await f.git(['config', 'includeIf.onbranch:never.path', '../future.cfg'], embedded);
    expect(await gitConfigWritePaths(f.cwd, f.home)).toEqual(expect.arrayContaining([
      join(embedded, '.git', 'config'), join(embedded, 'future.cfg'),
    ]));
  }, 15_000);

  it('fails closed on an invalid inactive config or unsupported interpolated target', async () => {
    const f = await fixture();
    await writeFile(f.inactive, '[invalid');
    expect(await gitConfigWritePaths(f.cwd, f.home)).toBeNull();
    await writeFile(f.inactive, '[include]\n path = %(prefix)/missing.cfg\n');
    expect(await gitConfigWritePaths(f.cwd, f.home)).toBeNull();
    await writeFile(f.inactive, ' '.repeat(1024 * 1024 + 1));
    expect(await gitConfigWritePaths(f.cwd, f.home)).toBeNull();
  });

  it('inspects a checkout whose file listing is larger than a megabyte', async () => {
    const f = await fixture();
    await mkdir(join(f.cwd, 'assets'));
    // 6,000 names of 200 characters: what a large project, or one with generated files, lists.
    const name = (i: number) => join(f.cwd, 'assets', `${String(i).padStart(5, '0')}-${'x'.repeat(190)}`);
    for (let i = 0; i < 6000; i += 500) await Promise.all(Array.from({ length: 500 }, (_, k) => writeFile(name(i + k), '')));
    expect(await gitConfigWritePaths(f.cwd, f.home)).toEqual(expect.arrayContaining([join(f.cwd, '.git', 'config')]));
  }, 60_000);

  it('refuses a config that could be changed through a second hardlink name', async () => {
    const f = await fixture();
    await link(f.active, join(f.cwd, 'mutable-alias'));
    expect(await gitConfigWritePaths(f.cwd, f.home)).toBeNull();
  });

  it('denies included-file changes, missing-target planting and parent replacement in the real sandbox', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture();
    const script = `const fs=require('node:fs');for(const p of process.argv.slice(1)){try{fs.writeFileSync(p,'[filter "new"]\\n clean = planted');process.exit(61)}catch{}}
try{fs.renameSync('policies','moved');process.exit(62)}catch{}fs.writeFileSync('source.txt','source');`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, f.active, f.inactive, f.future],
      cwd: f.cwd, runtimeHome: f.runtime, authorityHome: f.home, env: f.env, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd: f.cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(await readFile(join(f.cwd, 'source.txt'), 'utf8')).toBe('source');
      expect(await readFile(f.active, 'utf8')).toContain('known');
      await expect(readFile(f.future)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await command.cleanup?.(); }
  });
});
