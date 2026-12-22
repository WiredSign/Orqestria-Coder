import { afterEach, describe, expect, it, vi } from 'vitest';
import { link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStaticFiles, type FileBuildRecipe } from '../../../src/publish/fileHosting/build.ts';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() { const home = await mkdtemp(join(tmpdir(), 'file-build-')); directories.push(home); const source = join(home, 'source'); await mkdir(source); return { home, source }; }
const plain: FileBuildRecipe = { root: '.', outputDir: '.', command: null, packageManager: null };

describe('static file export', () => {
  it('freezes approved static files while omitting credentials, dependencies and server source', async () => {
    const f = await fixture(); await writeFile(join(f.source, 'index.html'), '<h1>Approved</h1>');
    await writeFile(join(f.source, '.env'), 'SECRET=hidden'); await writeFile(join(f.source, 'private.pem'), 'key');
    await writeFile(join(f.source, 'server.php'), '<?php secret();'); await writeFile(join(f.source, 'package.json'), '{}');
    await mkdir(join(f.source, 'assets')); await writeFile(join(f.source, 'assets', 'app.js'), 'document.title="Ready"');
    const files = await buildStaticFiles({ ...f, recipe: plain });
    expect(files.map(file => file.path)).toEqual(['assets/app.js', 'index.html']);
    await writeFile(join(f.source, 'index.html'), 'Changed after export');
    expect(Buffer.from(files.find(file => file.path === 'index.html')!.content, 'base64').toString()).toBe('<h1>Approved</h1>');
  });
  it('rejects symlinks and traversal before collecting files', async () => {
    const f = await fixture(); await writeFile(join(f.source, 'index.html'), 'OK');
    await symlink('/etc/passwd', join(f.source, 'stolen.txt'));
    await expect(buildStaticFiles({ ...f, recipe: plain })).rejects.toThrow();
    await expect(buildStaticFiles({ ...f, recipe: { ...plain, root: '..' } })).rejects.toThrow();
  });
  it('refuses secrets disguised as public assets and output without an entry page', async () => {
    const f = await fixture(); await writeFile(join(f.source, 'index.html'), '-----BEGIN OPENSSH PRIVATE KEY-----');
    await expect(buildStaticFiles({ ...f, recipe: plain })).rejects.toThrow();
    await rm(join(f.source, 'index.html')); await writeFile(join(f.source, 'app.js'), 'ok');
    await expect(buildStaticFiles({ ...f, recipe: plain })).rejects.toThrow();
  });
  it('refuses hard-linked files instead of copying another file through an alias',async()=>{
    const f=await fixture();await writeFile(join(f.home,'private.txt'),'private fixture');await link(join(f.home,'private.txt'),join(f.source,'index.html'));
    await expect(buildStaticFiles({...f,recipe:plain})).rejects.toThrow();
  });
  it('requires a lockfile and an available OS boundary before running project code', async () => {
    const f = await fixture(); await writeFile(join(f.source, 'package.json'), '{"scripts":{"build":"anything"}}');
    const recipe: FileBuildRecipe = { ...plain, outputDir: 'dist', command: ['npm', 'run', 'build'], packageManager: 'npm' };
    const run = vi.fn(); const isolate = vi.fn(async () => ({ ok: false as const, reason: 'unsupported_platform' as const }));
    await expect(buildStaticFiles({ ...f, recipe }, { run, isolate })).rejects.toThrow(); expect(run).not.toHaveBeenCalled();
    await writeFile(join(f.source, 'package-lock.json'), '{"lockfileVersion":3}');
    await expect(buildStaticFiles({ ...f, recipe }, { run, isolate })).rejects.toThrow(); expect(run).not.toHaveBeenCalled(); expect(isolate).toHaveBeenCalled();
  });
  it('builds only the frozen export in a disposable workspace, using locked install and isolated environment', async () => {
    const f = await fixture(); await writeFile(join(f.source, 'package.json'), '{"scripts":{"build":"anything"}}'); await writeFile(join(f.source, 'package-lock.json'), '{"lockfileVersion":3}');
    const commands: string[][] = []; const cleanups: string[] = [];
    const isolate = vi.fn(async input => {
      commands.push([input.binary, ...input.args]);
      expect(input.cwd).not.toBe(f.source); expect(input.runtimeHome).toBe(f.home);
      expect(await readFile(join(input.cwd, 'package.json'), 'utf8')).toContain('build');
      return { ok: true as const, binary: 'isolated', args: [], env: { PATH: '/usr/bin' }, kind: 'macos-sandbox' as const, cleanup: async () => { cleanups.push(input.cwd); } };
    });
    const run = vi.fn(async (_binary, _args, options) => {
      expect(options.cleanupGroupOnExit).toBe(true); expect(options.env).not.toHaveProperty('SSH_AUTH_SOCK');
      await mkdir(join(options.cwd, 'dist'), { recursive: true }); await writeFile(join(options.cwd, 'dist', 'index.html'), 'Built');
      return { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 0, stdout: '', stderr: '', truncated: false };
    });
    const files = await buildStaticFiles({ ...f, recipe: { ...plain, outputDir: 'dist', command: ['npm', 'run', 'build'], packageManager: 'npm' } }, { isolate, run });
    expect(commands).toEqual([['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], ['npm', 'run', 'build']]);
    expect(cleanups).toHaveLength(2); expect(files[0]?.path).toBe('index.html');
  });
  it.runIf(process.platform === 'darwin')('really builds under the OS sandbox without reading runtime credentials or retaining its workspace', async () => {
    const f = await fixture(); await mkdir(join(f.home,'secrets')); await mkdir(join(f.home,'publish'));
    await writeFile(join(f.home,'secrets','ssh-key'),'fixture-only-secret'); await writeFile(join(f.home,'token'),'fixture-only-owner');
    await writeFile(join(f.source,'package.json'),JSON.stringify({name:'sandbox-site',version:'1.0.0',scripts:{build:'node build.cjs'}}));
    await writeFile(join(f.source,'package-lock.json'),JSON.stringify({name:'sandbox-site',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'sandbox-site',version:'1.0.0'}}}));
    await writeFile(join(f.source,'build.cjs'),`const fs=require('node:fs');
      for(const path of ${JSON.stringify([join(f.home,'secrets','ssh-key'),join(f.home,'token')])}){
        let readable=false;try{fs.readFileSync(path);readable=true}catch{}
        if(readable)process.exit(9);
      }
      fs.mkdirSync('dist');fs.writeFileSync('dist/index.html','<h1>Isolated</h1>');`);
    const onSpawn=vi.fn(); const files=await buildStaticFiles({...f,onSpawn,recipe:{...plain,outputDir:'dist',command:['npm','run','build'],packageManager:'npm'}});
    expect(Buffer.from(files[0]!.content,'base64').toString()).toBe('<h1>Isolated</h1>'); expect(onSpawn).toHaveBeenCalledTimes(2);
    expect(await readdir(join(f.home,'agent-work'))).toEqual([]);expect(await readdir(join(f.home,'publish','file-build-freeze'))).toEqual([]);
  },30_000);
});
