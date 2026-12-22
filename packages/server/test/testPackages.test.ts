/**
 * Placing a project's packages in a worktree before its tests run (testPackages.ts): the main
 * checkout's dependency folders cloned in, workspace packages included, and the install run when
 * the worktree's lock file differs from the main checkout's.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeAgentIsolation, runProcess } from '@orqestria/providers';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { git } from '../src/git.ts';
import { placePackages, placeProvenOutputs, usePackageStore, type Runner } from '../src/testPackages.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

const COMMIT = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

let dir: string;
let repo: string;
let wt: string;

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Commits these files to the main checkout and makes the worktree from it. */
async function setup(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries({ '.gitignore': 'node_modules/\nvendor/\n', ...files })) if (content !== '' || path !== '.gitignore') write(repo, path, content);
  await git(repo, ['add', '-A']);
  await git(repo, [...COMMIT, 'commit', '-q', '-m', 'project']);
  await git(repo, ['worktree', 'add', '-q', wt, '-b', 'task/tests']);
}

/** A runner that records its calls and answers with `exitCode`. */
function recorder(exitCode = 0): { run: Runner; calls: Array<[string, string[], string]> } {
  const calls: Array<[string, string[], string]> = [];
  const run: Runner = async (binary, args, options) => {
    calls.push([binary, args, options.cwd]);
    return { exitCode, timedOut: false, stderr: exitCode ? 'npm ERR! network\n' : '' };
  };
  return { run, calls };
}

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
  wt = join(dir, 'wt');
});

afterEach(() => {
  cleanup(dir);
});

describe('placePackages', () => {
  it('does not execute package lifecycle hooks while preparing an automatic test', async () => {
    const marker = join(dir, 'install-hook-ran');
    const script = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)}`;
    await setup({
      'package.json': JSON.stringify({ name: 'test-packages-fixture', version: '1.0.0', scripts: { postinstall: script } }),
      'package-lock.json': JSON.stringify({ name: 'test-packages-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'test-packages-fixture', version: '1.0.0', hasInstallScript: true } } }),
    });
    const reports = await placePackages(repo, wt, {
      run: (binary, args, options) => runProcess(binary, [...args, '--offline', '--no-audit', '--no-fund'], options),
    });
    expect(reports.join('\n')).not.toContain('failed');
    expect(existsSync(marker)).toBe(false);
  });

  it('clones the top-level folders and each workspace package’s node_modules', async () => {
    await setup({ 'package.json': JSON.stringify({ workspaces: ['packages/*'] }), 'packages/ui/package.json': '{}', 'packages/server/package.json': '{}' });
    write(repo, 'node_modules/a/index.js', 'a\n');
    write(repo, 'packages/ui/node_modules/quill/x.js', 'quill\n');
    write(repo, 'vendor/autoload.php', '<?php\n');
    const lines = await placePackages(repo, wt, { run: recorder().run });
    expect(readFileSync(join(wt, 'node_modules/a/index.js'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(wt, 'packages/ui/node_modules/quill/x.js'), 'utf8')).toBe('quill\n');
    expect(readFileSync(join(wt, 'vendor/autoload.php'), 'utf8')).toBe('<?php\n');
    expect(existsSync(join(wt, 'packages/server/node_modules'))).toBe(false);
    expect(lines.join('\n')).toContain('packages/ui/node_modules');
  });

  it('reads workspaces given as { packages } and as plain paths', async () => {
    await setup({ 'package.json': JSON.stringify({ workspaces: { packages: ['apps/web'] } }), 'apps/web/package.json': '{}' });
    write(repo, 'apps/web/node_modules/b/index.js', 'b\n');
    await placePackages(repo, wt, { run: recorder().run });
    expect(readFileSync(join(wt, 'apps/web/node_modules/b/index.js'), 'utf8')).toBe('b\n');
  });

  it('leaves a folder the worktree already has alone', async () => {
    await setup({ 'package.json': '{}' });
    write(repo, 'node_modules/a/index.js', 'a\n');
    write(wt, 'node_modules/own.txt', 'own\n');
    await placePackages(repo, wt, { run: recorder().run });
    expect(readdirSync(join(wt, 'node_modules'))).toEqual(['own.txt']);
  });

  it('installs from the lock file when the main checkout has no packages either', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3}\n' });
    const { run, calls } = recorder();
    const lines = await placePackages(repo, wt, { run });
    expect(calls).toEqual([['npm', ['ci', '--ignore-scripts'], wt]]);
    expect(lines.join('\n')).toContain('The main checkout has no node_modules, so npm ci --ignore-scripts ran.');
  });

  it('installs from the lock file when the main checkout’s packages folder is empty or holds only caches', async () => {
    // Orqestria Finance 2026-12-15: an empty node_modules was copied as if it held the packages, nothing was installed,
    // and every comparison with the default branch failed at its first step, so none of them could answer.
    await setup({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3}\n' });
    // Only what tools leave behind: no package in it.
    mkdirSync(join(repo, 'node_modules', '.vitest-cache'), { recursive: true });
    const { run, calls } = recorder();
    const lines = await placePackages(repo, wt, { run });
    expect(calls).toEqual([['npm', ['ci', '--ignore-scripts'], wt]]);
    expect(lines.join('\n')).toContain('The main checkout has no node_modules, so npm ci --ignore-scripts ran.');
  });

  it('installs once per lock file and clones the packages into every later copy from the package store', async () => {
    // Orqestria Finance (2026-12-15): no packages in the main checkout, so every task copy, review copy and base check
    // installed 1.6-3 GB again. The first install is kept per project and lock file; later copies clone it.
    await setup({ 'package.json': JSON.stringify({ name: 'p', workspaces: ['packages/*'] }), 'package-lock.json': '{"v":1}\n', 'packages/a/package.json': '{"name":"a"}' });
    usePackageStore(join(dir, 'store'));
    try {
      const calls: string[] = [];
      const run: Runner = async (_binary, _args, options) => {
        calls.push(options.cwd);
        write(options.cwd, 'node_modules/dep/index.js', 'dep');
        write(options.cwd, 'packages/a/node_modules/x/index.js', 'x');
        return { exitCode: 0, timedOut: false, stderr: '' };
      };
      await placePackages(repo, wt, { run });
      expect(calls).toEqual([wt]);
      const second = join(dir, 'wt2');
      await git(repo, ['worktree', 'add', '-q', second, '-b', 'task/second']);
      const lines = await placePackages(repo, second, { run });
      expect(calls).toEqual([wt]);
      expect(readFileSync(join(second, 'node_modules/dep/index.js'), 'utf8')).toBe('dep');
      expect(readFileSync(join(second, 'packages/a/node_modules/x/index.js'), 'utf8')).toBe('x');
      expect(lines.join('\n')).toContain('package store');
      // A task that changed the lock file installs its own, and the main checkout gets nothing.
      const third = join(dir, 'wt3');
      await git(repo, ['worktree', 'add', '-q', third, '-b', 'task/third']);
      writeFileSync(join(third, 'package-lock.json'), '{"v":2}\n');
      await placePackages(repo, third, { run });
      expect(calls).toEqual([wt, third]);
      expect(existsSync(join(repo, 'node_modules'))).toBe(false);
    } finally {
      usePackageStore(null);
    }
  });

  it('installs nothing without a lock file, so no lock file is written into the task', async () => {
    await setup({ 'package.json': '{}', 'composer.json': '{}' });
    const { run, calls } = recorder();
    const lines = await placePackages(repo, wt, { run });
    expect(calls).toEqual([]);
    expect(lines.join('\n')).toContain('there is no lock file to install it from');
  });

  it('takes away a link the preview left, clones instead, and leaves the main checkout’s folder alone', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{}\n' });
    write(repo, 'node_modules/a/index.js', 'a\n');
    symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'), 'dir');
    write(wt, 'package-lock.json', '{"changed":true}\n');
    const { run, calls } = recorder();
    await placePackages(repo, wt, { run });
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(wt, 'node_modules/a/index.js'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(repo, 'node_modules/a/index.js'), 'utf8')).toBe('a\n');
    expect(calls).toEqual([['npm', ['ci', '--ignore-scripts'], wt]]);
  });

  it('never installs through a link to somewhere else', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{}\n' });
    write(dir, 'elsewhere/a/index.js', 'a\n');
    symlinkSync(join(dir, 'elsewhere'), join(wt, 'node_modules'), 'dir');
    write(wt, 'package-lock.json', '{"changed":true}\n');
    const { run, calls } = recorder();
    const lines = await placePackages(repo, wt, { run });
    expect(calls).toEqual([]);
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(lines.join('\n')).toContain('node_modules is a link');
  });

  it('installs nothing into a folder git does not ignore', async () => {
    await setup({ '.gitignore': '', 'package.json': '{}', 'package-lock.json': '{}\n' });
    const { run, calls } = recorder();
    const lines = await placePackages(repo, wt, { run });
    expect(calls).toEqual([]);
    expect(lines.join('\n')).toContain('git does not ignore node_modules');
  });

  it('puts back a tracked file the install changed', async () => {
    await setup({ 'package.json': '{}', 'yarn.lock': '# yarn v1\n' });
    write(wt, 'yarn.lock', '# yarn v1\n# changed by the task\n');
    await git(wt, ['add', 'yarn.lock']);
    await git(wt, [...COMMIT, 'commit', '-q', '-m', 'task lock']);
    const run: Runner = async (_binary, _args, options) => {
      writeFileSync(join(options.cwd, 'yarn.lock'), '# rewritten by the install\n');
      return { exitCode: 0, timedOut: false, stderr: '' };
    };
    const lines = await placePackages(repo, wt, { run });
    expect(readFileSync(join(wt, 'yarn.lock'), 'utf8')).toBe('# yarn v1\n# changed by the task\n');
    expect(lines.join('\n')).toContain('put back what yarn install --ignore-scripts changed: yarn.lock');
  });

  it('stops before the next folder once the step is cancelled', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{}\n' });
    write(repo, 'node_modules/a/index.js', 'a\n');
    const controller = new AbortController();
    controller.abort();
    const { run, calls } = recorder();
    expect(await placePackages(repo, wt, { run, signal: controller.signal })).toEqual([]);
    expect(existsSync(join(wt, 'node_modules'))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('installs nothing for a manifest the folder has no packages for', async () => {
    await setup({ 'README.md': '# docs\n' });
    const { run, calls } = recorder();
    expect(await placePackages(repo, wt, { run })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('runs the install when the worktree’s lock file differs from the main checkout’s', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{"lockfileVersion":3}\n', 'composer.json': '{}', 'composer.lock': '{}\n' });
    write(repo, 'node_modules/a/index.js', 'a\n');
    write(repo, 'vendor/autoload.php', '<?php\n');
    const same = recorder();
    await placePackages(repo, wt, { run: same.run });
    expect(same.calls).toEqual([]);

    write(wt, 'package-lock.json', '{"lockfileVersion":3,"packages":{"node_modules/b":{}}}\n');
    write(wt, 'composer.lock', '{"packages":[]}\n');
    const changed = recorder();
    const lines = await placePackages(repo, wt, { run: changed.run });
    expect(changed.calls).toEqual([['npm', ['ci', '--ignore-scripts'], wt], ['composer', ['install', '--no-interaction', '--no-scripts', '--no-plugins'], wt]]);
    expect(lines.join('\n')).toContain('package-lock.json differs');
  });

  it('reports a failed install and goes on', async () => {
    await setup({ 'package.json': '{}', 'package-lock.json': '{}\n' });
    write(wt, 'package-lock.json', '{"changed":true}\n');
    const lines = await placePackages(repo, wt, { run: recorder(1).run });
    expect(lines.join('\n')).toContain('npm ci --ignore-scripts failed');
  });
});


describe('relocated generated tools', () => {
  it('keeps external references, ordinary path text and existing outputs unchanged', async () => {
    await setup({ '.gitignore': '.tools/\n', 'README.md': '# Calibration\n' });
    const external = `${repo}/../repo-sibling/interpreter`;
    write(repo, '.tools/notes', `source=${repo}\n`);
    write(repo, '.tools/external', `#!${external}\nopaque body\n`);
    symlinkSync(process.execPath, join(repo, '.tools/system'));
    await placeProvenOutputs(repo, wt);
    expect(readFileSync(join(wt, '.tools/notes'), 'utf8')).toBe(`source=${repo}\n`);
    expect(readFileSync(join(wt, '.tools/external'), 'utf8')).toBe(`#!${external}\nopaque body\n`);
    expect(readlinkSync(join(wt, '.tools/system'))).toBe(process.execPath);
    write(wt, '.tools/notes', 'existing output');
    await placeProvenOutputs(repo, wt);
    expect(readFileSync(join(wt, '.tools/notes'), 'utf8')).toBe('existing output');
  });
  it.for(['entrypoint', 'linked resource'])('executes a copied %s without reading its source workspace', async (kind, context) => {
    const isolation = await probeAgentIsolation();
    if (!isolation.supported) { context.skip(`OS isolation unavailable: ${isolation.reason}`); return; }
    await setup({ '.gitignore': '.tools/\n', 'README.md': '# Calibration\n' });
    mkdirSync(join(repo, '.tools/bin'), { recursive: true });
    symlinkSync(process.execPath, join(repo, '.tools/bin/interpreter'));
    write(repo, '.tools/input', 'calibration');
    symlinkSync(join(repo, '.tools/input'), join(repo, '.tools/alias'));
    const original = `#!${kind === 'entrypoint' ? join(repo, '.tools/bin/interpreter') : process.execPath}
import fs from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(fs.readFileSync(new URL('../${kind === 'linked resource' ? 'alias' : 'input'}', import.meta.url), 'utf8'), 'calibration');
console.log('TOOL_VERIFIED');
`;
    write(repo, '.tools/bin/verify', original);
    chmodSync(join(repo, '.tools/bin/verify'), 0o755);
    await placeProvenOutputs(repo, wt);
    const owner = join(dir, 'owner'); mkdirSync(owner);
    const runner = new ProviderProbeRunner({ home: dir, originalHome: owner });
    const result = await runner.runProgram(join(wt, '.tools/bin/verify'), [], { cwd: wt, timeoutMs: 10000 });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('TOOL_VERIFIED');
    expect(readFileSync(join(repo, '.tools/bin/verify'), 'utf8')).toBe(original);
    expect(readFileSync(join(repo, '.tools/input'), 'utf8')).toBe('calibration');
  });
});
