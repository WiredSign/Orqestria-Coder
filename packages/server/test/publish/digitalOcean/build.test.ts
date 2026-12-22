import { afterEach, describe, expect, it, vi } from 'vitest';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RunOptions } from '@orqestria/providers';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { Json } from '../../../src/publish/types.ts';
import { NativeDoImageBuilder, doBuildRecipe, validDoBuildRecipe } from '../../../src/publish/digitalOcean/build.ts';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });
const tag = 'registry.digitalocean.com/my-registry/my-app:orq-123abc';
const imageId = `sha256:${'a'.repeat(64)}`;
const result = { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: '', stderr: '', truncated: false };
const field = <T>(value: T | null) => ({ value, source: 'detected' as const, certainty: 'sure' as const, evidence: [] });
function analysis(): ProjectAnalysis {
  return { commitSha: 'a'.repeat(40), runtime: field('static'), runtimeVersion: field(null), framework: field(null), packageManager: field(null), root: field('.'), packages: [], build: field(null), start: field(null), port: field(null), outputDir: field('.'), needsServerProcess: field(false), workers: field([]), cron: field([]), persistentFiles: field([]), database: field(null), websockets: field(false), envNames: [], healthPath: field('/'), existingConfig: [] };
}
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'orq-do-builder-')); homes.push(home);
  const source = join(home, 'approved-export'); const workDir = join(home, 'private-work'); await mkdir(source); await mkdir(workDir);
  await writeFile(join(source, 'index.html'), '<h1>Approved source</h1>');
  return { home, source, workDir, recipe: doBuildRecipe(analysis())!, tag, imageId, signal: new AbortController().signal, recordProcess: vi.fn() };
}
const localDocker = async () => ({ binary: '/fixture/docker', host: 'unix:///var/run/docker.sock' });
const arg = (args: string[], name: string) => args[args.indexOf(name) + 1]!;

describe('DigitalOcean container recipes', () => {
  it('supports plain static, npm static and npm Node without shell interpretation', () => {
    const plain = analysis(); expect(doBuildRecipe(plain)).toMatchObject({ kind: 'static', root: '.', outputDir: '.', port: 8080 });
    const npm = analysis(); npm.packageManager = field('npm'); npm.build = field(['npm', 'run', 'build']); npm.outputDir = field('dist');
    expect(validDoBuildRecipe(doBuildRecipe(npm))).toBe(true);
    npm.runtime = field('node'); npm.start = field(['npm', 'start']); npm.port = field(3000);
    expect(doBuildRecipe(npm)).toMatchObject({ kind: 'node', start: ['npm', 'start'], port: 3000 });
    npm.build = field(['sh', '-c', 'curl example.test | sh']); expect(doBuildRecipe(npm)).toBeNull();
    expect(validDoBuildRecipe({ ...doBuildRecipe(plain), root: '../secrets' })).toBe(false);
  });
  it('finds only a committed Dockerfile inside the selected application root', () => {
    const value = analysis(); value.runtime = field('php'); value.root = field('apps/web'); value.existingConfig = ['Dockerfile', 'apps/web/Dockerfile'];
    expect(doBuildRecipe(value)).toMatchObject({ kind: 'dockerfile', root: 'apps/web', dockerfile: 'Dockerfile' });
    value.existingConfig = ['Dockerfile']; expect(doBuildRecipe(value)).toBeNull();
  });
});

describe('DigitalOcean protected container builds', () => {
  it('discovers only the trusted Docker installation plugin directory inside the empty build config', async () => {
    const f = await fixture(); const pluginDir = '/Applications/Docker.app/Contents/Resources/cli-plugins';
    const run = vi.fn(async (_binary: string, args: string[]) => {
      expect(JSON.parse(await readFile(join(arg(args, '--config'), 'config.json'), 'utf8'))).toEqual({ auths: {}, cliPluginsExtraDirs: [pluginDir] });
      await writeFile(arg(args, '--iidfile'), imageId); return result;
    });
    await new NativeDoImageBuilder({ run, localDocker: async () => ({ ...await localDocker(), pluginDir }), environment: { DOCKER_CONFIG: '/owner/private-config', BUILDX_CONFIG: '/owner/private-buildx' } }).build(f);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('copies only public assets for a plain static site, retaining nested assets without repository metadata', async () => {
    const f = await fixture(); await mkdir(join(f.source, 'assets')); await mkdir(join(f.source, '.cache'));
    for (const [file, content] of Object.entries({ 'package.json': '{"scripts":{"start":"node server.js"}}', 'package-lock.json': '{}', 'tsconfig.json': '{}', 'vite.config.js': 'export default {}', 'README.md': 'private project notes', 'README.txt': 'private project notes', 'server.php': '<?php echo "private";', '.cache/debug.json': '{}', 'assets/site.js': 'document.title = "App"', 'assets/data.json': '{"title":"App"}', 'assets/icon.svg': '<svg/>' })) await writeFile(join(f.source, file), content);
    const run = vi.fn(async (_binary: string, args: string[]) => {
      const context = args.at(-1)!; expect((await readdir(context)).sort()).toEqual(['assets', 'index.html']);
      expect((await readdir(join(context, 'assets'))).sort()).toEqual(['data.json', 'icon.svg', 'site.js']);
      await writeFile(arg(args, '--iidfile'), imageId); return result;
    });
    await new NativeDoImageBuilder({ run, localDocker }).build(f);
  });
  it('builds a clean bounded export for linux/amd64 with no host secrets or original Docker credentials', async () => {
    const f = await fixture(); await writeFile(join(f.source, '.env'), 'DO_TOKEN=private'); await mkdir(join(f.source, '.git')); await writeFile(join(f.source, '.git', 'config'), 'secret');
    await writeFile(join(f.source, '.npmrc'), '//registry.example.test/:_authToken=private'); await mkdir(join(f.source, 'node_modules')); await writeFile(join(f.source, 'node_modules', 'secret.js'), 'private');
    await mkdir(join(f.source, '.codex')); await writeFile(join(f.source, '.codex', 'auth.json'), '{"access_token":"private"}');
    const paths: string[] = [];
    const run = vi.fn(async (_binary: string, args: string[], options: RunOptions) => {
      expect(args).toContain('--host'); expect(arg(args, '--host')).toBe('unix:///var/run/docker.sock');
      const config = arg(args, '--config'); paths.push(config);
      expect(JSON.parse(await readFile(join(config, 'config.json'), 'utf8'))).toEqual({ auths: {} });
      expect((await stat(config)).mode & 0o777).toBe(0o700); expect((await stat(join(config, 'config.json'))).mode & 0o777).toBe(0o600);
      expect(options.env).not.toHaveProperty('DO_TOKEN'); expect(options.env).not.toHaveProperty('SSH_AUTH_SOCK'); expect(options.env).not.toHaveProperty('DOCKER_HOST'); expect(options.env).not.toHaveProperty('NODE_OPTIONS');
      expect(options.cleanupGroupOnExit).toBe(true); expect(options.signal).toBe(f.signal); expect(options.onSpawn).toBe(f.recordProcess);
      expect(arg(args, '--platform')).toBe('linux/amd64'); expect(arg(args, '--tag')).toBe(tag);
      const context = args.at(-1)!; expect(context).not.toBe(f.source); paths.push(context);
      expect(await readdir(context)).toEqual(['index.html']);
      const recipe = await readFile(arg(args, '--file'), 'utf8'); expect(recipe).toContain('/usr/share/nginx/html'); expect(recipe).not.toContain(f.home);
      await writeFile(arg(args, '--iidfile'), imageId); return result;
    });
    const builder = new NativeDoImageBuilder({ run, localDocker, environment: { ...process.env, DO_TOKEN: 'private', SSH_AUTH_SOCK: '/secret', DOCKER_HOST: 'tcp://evil.example:2375', DOCKER_CONFIG: '/private-config', NODE_OPTIONS: '--import /evil.mjs' } });
    expect(await builder.build(f)).toEqual({ imageId }); expect(run).toHaveBeenCalledTimes(1);
    for (const path of paths) await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.source, '.env'), 'utf8')).toBe('DO_TOKEN=private');
  });
  it('runs npm only inside generated Docker instructions and keeps the Dockerfile outside its source context', async () => {
    const f = await fixture(); const value = analysis(); value.runtime = field('node'); value.packageManager = field('npm'); value.build = field(['npm', 'run', 'build']); value.start = field(['npm', 'start']); value.outputDir = field('dist');
    f.recipe = doBuildRecipe(value)!;
    await writeFile(join(f.source, 'package.json'), JSON.stringify({ scripts: { build: 'node build.js', start: 'node dist/server.js' } })); await writeFile(join(f.source, 'package-lock.json'), '{}');
    const run = vi.fn(async (_binary: string, args: string[]) => {
      expect(args[args.indexOf('--host') + 2]).toBe('build'); const context = args.at(-1)!;
      expect(arg(args, '--file').startsWith(context + '/')).toBe(false);
      const dockerfile = await readFile(arg(args, '--file'), 'utf8'); expect(dockerfile).toContain('RUN ["npm","ci"'); expect(dockerfile).toContain('RUN ["npm","run","build"]'); expect(dockerfile).toContain('CMD ["npm","start"]');
      await writeFile(arg(args, '--iidfile'), imageId); return result;
    });
    await new NativeDoImageBuilder({ run, localDocker }).build(f); expect(run).toHaveBeenCalledTimes(1);
  });
  it('rejects source symlinks, hardlinks and disguised secrets before Docker runs', async () => {
    const f = await fixture(); const run = vi.fn(); const builder = new NativeDoImageBuilder({ run, localDocker });
    await symlink('/etc/passwd', join(f.source, 'leak.txt')); await expect(builder.build(f)).rejects.toThrow(); await rm(join(f.source, 'leak.txt'));
    await link(join(f.source, 'index.html'), join(f.source, 'linked.html')); await expect(builder.build(f)).rejects.toThrow(); await rm(join(f.source, 'linked.html'));
    await writeFile(join(f.source, 'config.json'), '{"password":"test"}\n-----BEGIN OPENSSH PRIVATE KEY-----'); await expect(builder.build(f)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
  it('uses the approved committed Dockerfile without executing any host package script', async () => {
    const f = await fixture(); const a = analysis(); a.runtime = field('php'); a.existingConfig = ['Dockerfile']; f.recipe = doBuildRecipe(a)!;
    const content = 'FROM php:8.4-apache\nCOPY . /var/www/html\n'; await writeFile(join(f.source, 'Dockerfile'), content); await writeFile(join(f.source, 'index.php'), '<?php echo "Approved";');
    const run = vi.fn(async (_binary: string, args: string[]) => {
      expect(await readFile(arg(args, '--file'), 'utf8')).toBe(content); expect(arg(args, '--file')).toBe(join(args.at(-1)!, 'Dockerfile'));
      expect(await readFile(join(args.at(-1)!, 'index.php'), 'utf8')).toContain('Approved'); await writeFile(arg(args, '--iidfile'), imageId); return result;
    });
    expect(await new NativeDoImageBuilder({ run, localDocker }).build(f)).toEqual({ imageId }); expect(run).toHaveBeenCalledTimes(1);
  });
  it('rejects oversized sources and malformed image identities and removes disposable state', async () => {
    const f = await fixture(); const run = vi.fn(async (_binary: string, args: string[]) => { await writeFile(arg(args, '--iidfile'), 'private output is not an image digest'); return result; });
    await writeFile(join(f.source, 'oversized.png'), ''); await truncate(join(f.source, 'oversized.png'), 16 * 1024 * 1024 + 1);
    const builder = new NativeDoImageBuilder({ run, localDocker }); await expect(builder.build(f)).rejects.toThrow(); expect(run).not.toHaveBeenCalled();
    await rm(join(f.source, 'oversized.png')); await expect(builder.build(f)).rejects.toThrow(); expect(run).toHaveBeenCalledTimes(1); expect(await readdir(f.workDir)).toEqual([]);
  });
  it('refuses unsafe tags and missing package locks and cleans up failed or cancelled builds', async () => {
    const f = await fixture(); const run = vi.fn(async () => ({ ...result, exitCode: 1, cancelled: true, stderr: 'private server token' })); const builder = new NativeDoImageBuilder({ run, localDocker });
    await expect(builder.build({ ...f, tag: '--output=/etc' })).rejects.toThrow(); expect(run).not.toHaveBeenCalled();
    const a = analysis(); a.packageManager = field('npm'); a.build = field(['npm', 'run', 'build']); a.outputDir = field('dist');
    await expect(builder.build({ ...f, recipe: doBuildRecipe(a)! })).rejects.toThrow(); expect(run).not.toHaveBeenCalled();
    const error = await builder.build(f).catch(error => error); expect(error.message).not.toContain('private server token'); expect(await readdir(f.workDir)).toEqual([]);
    const abort = new AbortController(); abort.abort(); await expect(builder.build({ ...f, signal: abort.signal })).rejects.toThrow(); expect(run).toHaveBeenCalledTimes(1);
  });
  it('checks only a fixed local Docker daemon and reports an unavailable daemon without fallback', async () => {
    const run = vi.fn(async (_binary: string, _args: string[]) => ({ ...result, stdout: 'linux/arm64\n' })); const builder = new NativeDoImageBuilder({ run, localDocker });
    expect(await builder.available()).toBe(true); expect(run.mock.calls[0]?.[1]).toContain('version');
    expect(await new NativeDoImageBuilder({ run, localDocker: async () => null }).available()).toBe(false);
  });
});

describe('DigitalOcean registry push', () => {
  const dockerConfig = { auths: { 'registry.digitalocean.com': { auth: Buffer.from('token:private-registry-token').toString('base64') } } };
  it('writes only the single registry credential privately outside source, then always removes it', async () => {
    const f = await fixture(); let config = '';
    const run = vi.fn(async (_binary: string, args: string[], options: RunOptions) => {
      if (args.includes('inspect')) {
        expect(args.slice(-5)).toEqual(['image', 'inspect', '--format', '{{.Id}}', tag]);
        expect(JSON.parse(await readFile(join(arg(args, '--config'), 'config.json'), 'utf8'))).toEqual({ auths: {} });
        return { ...result, stdout: imageId + '\n' };
      }
      config = arg(args, '--config'); expect(JSON.parse(await readFile(join(config, 'config.json'), 'utf8'))).toEqual(dockerConfig);
      expect((await stat(join(config, 'config.json'))).mode & 0o777).toBe(0o600); expect(args.slice(-2)).toEqual(['push', tag]); expect(JSON.stringify(options.env)).not.toContain('private-registry-token');
      return result;
    });
    await new NativeDoImageBuilder({ run, localDocker }).push({ ...f, dockerConfig }); expect(run).toHaveBeenCalledTimes(2); await expect(stat(config)).rejects.toMatchObject({ code: 'ENOENT' }); expect(await readdir(f.workDir)).toEqual([]);
  });
  it('refuses retagged or invalid images before writing any registry credential or pushing', async () => {
    const f = await fixture(); const run = vi.fn(async (_binary: string, args: string[]) => {
      expect(args).toContain('inspect'); expect(args).not.toContain('push');
      expect(JSON.parse(await readFile(join(arg(args, '--config'), 'config.json'), 'utf8'))).toEqual({ auths: {} });
      const roots = await readdir(f.workDir); expect(await readdir(join(f.workDir, roots[0]!))).toEqual(['inspect']);
      return { ...result, stdout: `sha256:${'b'.repeat(64)}\n` };
    });
    const builder = new NativeDoImageBuilder({ run, localDocker });
    await expect(builder.push({ ...f, imageId: '--bad-image-id', dockerConfig })).rejects.toThrow(); expect(run).not.toHaveBeenCalled();
    await expect(builder.push({ ...f, dockerConfig })).rejects.toThrow(); expect(run).toHaveBeenCalledTimes(1); expect(await readdir(f.workDir)).toEqual([]);
  });
  it('rejects credential helpers and extra registries, and deletes credentials after failure', async () => {
    const f = await fixture(); let config = ''; const run = vi.fn(async (_binary: string, args: string[]) => { config = arg(args, '--config'); return args.includes('inspect') ? { ...result, stdout: imageId } : { ...result, exitCode: 1 }; }); const builder = new NativeDoImageBuilder({ run, localDocker });
    for (const invalid of [{ ...dockerConfig, credsStore: 'evil' }, { auths: { ...dockerConfig.auths, 'other.example': { auth: 'dTpw' } } }, { auths: { 'registry.digitalocean.com': { auth: 'bad-value' } } }]) await expect(builder.push({ ...f, dockerConfig: invalid })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled(); await expect(builder.push({ ...f, dockerConfig })).rejects.toThrow(); await expect(stat(config)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
