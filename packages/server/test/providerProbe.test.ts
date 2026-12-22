import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolateAgentCommand, probeAgentIsolation, runProcess, type AgentIsolationInput, type ProviderAuthenticationOptions, type RunOptions, type RunResult } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { DomainError } from '../src/errors.ts';
import { withRequestLocale } from '../src/locale.ts';
import { listTools } from '../src/mcpTools.ts';
import { CodexImageEngine } from '../src/images/engine.ts';
import { placePackages } from '../src/testPackages.ts';
import { EnvironmentStore } from '../src/environment/store.ts';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs(); const finished = dirs.splice(0);
  if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') await Promise.all(finished.map((dir) => rm(dir, { recursive: true, force: true })));
});
const ok = (stdout = ''): RunResult => ({ exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1, timedOut: false, cancelled: false, truncated: false });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-host-probe-')); dirs.push(dir);
  const home = join(dir, 'runtime'); const owner = join(dir, 'owner'); const authHome = join(dir, 'private-login');
  await Promise.all([home, owner, authHome].map((path) => mkdir(path)));
  return { dir, home, owner, authHome };
}
const supported = async () => ({ supported: true as const, kind: 'macos-sandbox' as const, launcher: '/usr/bin/sandbox-exec' });

describe('host provider probe boundary', () => {
  it.for(['python-tool', 'asset-tool'] as const)('keeps preserved project files private without blocking unrelated programs for a retained %s link', async (tool, context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const f = await fixture();
    const cwd = join(f.dir, 'new-project');
    const retained = join(f.home, 'preserved-files', 'old-task');
    const secrets = join(f.home, 'secrets');
    await Promise.all([cwd, retained, secrets].map(path => mkdir(path, { recursive: true })));
    await symlink(process.execPath, join(retained, tool));
    const privateFile = join(retained, 'private.env');
    await writeFile(privateFile, 'retained-owner-data');
    const script = `const fs=require('node:fs'); try {fs.readFileSync(${JSON.stringify(privateFile)});process.exit(21)} catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e} console.log('unrelated-project-works');`;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const result = await runner.runProgram(process.execPath, ['-e', script], { cwd, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('unrelated-project-works');
    expect(await readFile(privateFile, 'utf8')).toBe('retained-owner-data');
    // Host authority remains stricter than retained project content.
    await symlink(process.execPath, join(secrets, 'escaped-secret'));
    const refused = await runner.runProgram(process.execPath, ['-e', "console.log('must-not-run')"], { cwd, timeoutMs: 5000 });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout).not.toContain('must-not-run');
  });

  it.for(['host', 'managed-build'] as const)('runs child tools from the selected managed environment (%s) without exposing or changing runtime siblings', async (source, context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const f = await fixture(); const cwd = join(f.home, 'worktrees', 'task');
    const toolStore = join(f.dir, 'tool-store'); const reference = join(f.home, 'references', 'selected');
    const token = join(f.home, 'token'); const sibling = join(f.home, 'environments', 'other', 'private');
    const builds = join(f.home, 'environment', 'builds'); const siblingBuild = join(builds, 'other', 'private');
    await Promise.all([cwd, toolStore, join(f.home, 'references'), join(f.home, 'environments', 'other'), join(builds, 'other')].map(path => mkdir(path, { recursive: true })));
    await Promise.all([writeFile(token, 'private-owner'), writeFile(sibling, 'other-environment'), writeFile(siblingBuild, 'other-build'), writeFile(reference, 'selected-reference')]);
    await mkdir(join(toolStore, 'bin'));
    const tool = join(toolStore, 'bin', 'managed-tool');
    await writeFile(tool, `#!${process.execPath}\nprocess.stdout.write('managed-child-ok');\n`, { mode: 0o700 });
    let selectedTool = tool;
    if (source === 'managed-build') {
      await symlink(toolStore, join(builds, 'abcd'), 'dir');
      selectedTool = join(builds, 'abcd', 'bin', 'managed-tool');
    }
    const store = new EnvironmentStore(join(f.home, 'environments'));
    await store.materialize({ key: 'abcd', matches: [{ name: 'managed-tool', source: source === 'host' ? 'host' : 'nix', version: null, binaries: { 'managed-tool': selectedTool } }], gap: [], offer: null, unsatisfiable: [] });
    const bin = await store.link('task:fixture', 'abcd', cwd);
    const selectedBin = await realpath(bin);
    const body = `const fs=require('node:fs'),cp=require('node:child_process');
const child=cp.spawnSync('managed-tool',[],{encoding:'utf8'});if(child.error)throw child.error;
if(child.status!==0||child.stdout!=='managed-child-ok')throw new Error(JSON.stringify(child));
if(fs.readFileSync(${JSON.stringify(reference)},'utf8')!=='selected-reference')process.exit(20);
for(const file of ${JSON.stringify([token, sibling, siblingBuild])}){try{fs.readFileSync(file);process.exit(21)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}}
for(const file of ${JSON.stringify([tool, join(selectedBin, 'unapproved-tool')])}){try{fs.writeFileSync(file,'changed');process.exit(22)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}}
for(const folder of ${JSON.stringify([f.home, join(f.home, 'environments'), builds])}){try{fs.readdirSync(folder);process.exit(23)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}}
console.log('managed-child-without-authority');`;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const result = await runner.runProgram(process.execPath, ['-e', body], { cwd, timeoutMs: 5000, pathPrefix: bin, readPaths: [reference] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('managed-child-without-authority');
    expect(await readFile(tool, 'utf8')).toContain('managed-child-ok');
    expect(await readFile(token, 'utf8')).toBe('private-owner');
  });

  it('prepares the same private writable package caches for CLI children and host project programs', async (context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const f = await fixture(); const cwd = join(f.dir, 'project'); await mkdir(cwd);
    const code = "const fs=require('node:fs'),path=require('node:path');for(const key of ['npm_config_cache','YARN_CACHE_FOLDER','COMPOSER_HOME','COMPOSER_CACHE_DIR']){fs.mkdirSync(process.env[key],{recursive:true});fs.writeFileSync(path.join(process.env[key],'proof'),'ok')}console.log('writable')";
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const program = await runner.prepareProgram({ binary: process.execPath, args: ['-e', code], cwd });
    const cli = await isolateAgentCommand({ binary: process.execPath, args: ['-e', code], cwd, runtimeHome: f.home,
      denyReadDirs: [], denyReadFiles: [], env: { ...process.env, HOME: f.owner }, provider: 'codex', runsProjectCode: true });
    expect(cli.ok).toBe(true); if (!cli.ok) { await program.release(); return; }
    const cachePaths = (env: NodeJS.ProcessEnv) => Object.fromEntries(['npm_config_cache', 'YARN_CACHE_FOLDER', 'COMPOSER_HOME', 'COMPOSER_CACHE_DIR']
      .map((key) => [key, env[key] ? relative(env.TMPDIR!, env[key]!) : null]));
    try {
      expect(cachePaths(cli.env)).toEqual(cachePaths(program.env));
      expect(cachePaths(cli.env)).toEqual({ npm_config_cache: 'npm-cache', YARN_CACHE_FOLDER: 'yarn-cache', COMPOSER_HOME: 'composer', COMPOSER_CACHE_DIR: 'composer-cache' });
      // Orqestria Finance (2026-12-13): npm ci failed with EPERM on ~/Library/Caches/node-gyp until the lead moved it by hand.
      expect(Object.fromEntries(['npm_config_devdir', 'PIP_CACHE_DIR', 'GOCACHE'].map((key) => [key, cli.env[key] ? relative(cli.env.TMPDIR!, cli.env[key]!) : null])))
        .toEqual({ npm_config_devdir: 'node-gyp', PIP_CACHE_DIR: 'pip-cache', GOCACHE: 'go-build' });
      expect(cli.env.TMPDIR).not.toBe(program.env.TMPDIR);
      for (const prepared of [cli, program]) {
        const result = await runProcess(prepared.binary, prepared.args, { cwd, env: prepared.env, timeoutMs: 5000 });
        expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout.trim()).toBe('writable');
      }
    } finally { await cli.cleanup?.(); await program.release(); }
  });

  it.each([['ENOSPC', () => m.srv_core_host_disk_full()], ['EMFILE', () => m.srv_core_host_fault({ code: 'EMFILE' })]] as const)(
    'names the fault of this computer (%s) instead of asking for a sign-in or blaming the isolation', async (code, said) => {
      const f = await fixture();
      const fault = Object.assign(new Error(code), { code });
      const base = { platform: 'darwin' as const, run: async () => ok() };
      for (const deps of [
        { ...base, probeIsolation: supported, authenticate: async () => ({ ok: false as const, reason: 'host_fault' as const, code }) },
        { ...base, probeIsolation: supported, authenticate: async () => { throw fault; } },
        { ...base, probeIsolation: async () => { throw fault; } },
      ]) {
        const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, deps);
        const result = await runner.forProvider('antigravity')('agy', ['models'], { cwd: f.dir, timeoutMs: 1000 });
        expect(result.stderr).toBe(said());
      }
      const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { ...base, probeIsolation: async () => { throw fault; } });
      expect((await runner.runProgram(process.execPath, ['-v'], { cwd: f.dir, timeoutMs: 1000 })).stderr).toBe(said());
    });

  it('says why the runtime refused a run, instead of blaming the isolation', async () => {
    const f = await fixture();
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, env: { ...process.env, PATH: '/usr/bin:/bin' } }, {
      run: async () => { throw new DomainError('conflict', m.srv_core_power_blocked()); }, platform: 'darwin', probeIsolation: supported,
      authenticate: async () => ({ ok: true, env: {}, secrets: [] }),
      isolate: async (input) => ({ ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: {} }) });
    const result = await runner.forProvider('codex')('codex', ['login', 'status'], { cwd: f.dir, timeoutMs: 1000 });
    expect(result.stderr).toBe(m.srv_core_power_blocked());
  });

  it('adds what the isolation blocked to a failed check, and nothing to one that worked', async () => {
    const f = await fixture();
    const failed = { exitCode: 1, stdout: '', stderr: 'Error loading configuration: Permission denied (os error 13)' } as RunResult;
    for (const [result, expected] of [
      [failed, `Error loading configuration: Permission denied (os error 13)\n${m.srv_ssh_isolation_blocked({ list: 'write ~/.codex/.sandbox_migration' })}`],
      [{ ...failed, exitCode: 0, stderr: '' }, ''],
    ] as const) {
      const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, env: { ...process.env, PATH: '/usr/bin:/bin' } }, {
        run: async () => result, platform: 'darwin', probeIsolation: supported, authenticate: async () => ({ ok: true, env: {}, secrets: [] }),
        isolate: async (input) => ({ ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: {}, blocked: async () => ['write ~/.codex/.sandbox_migration'] }) });
      expect((await runner.forProvider('codex')('codex', ['login', 'status'], { cwd: f.dir, timeoutMs: 1000 })).stderr).toBe(expected);
    }
  });

  it('names what the isolation refused a failed program run (the project\'s tests), and nothing for one that worked', async () => {
    const f = await fixture();
    const failed = { exitCode: 1, stdout: '', stderr: 'FAIL test/ocr.test.ts' } as RunResult;
    for (const [result, expected] of [
      [failed, { blocked: ['write ~/Library/Caches/electron'], stderr: `FAIL test/ocr.test.ts\n${m.srv_ssh_isolation_blocked({ list: 'write ~/Library/Caches/electron' })}` }],
      [{ ...failed, exitCode: 0, stderr: '' }, { stderr: '' }],
    ] as const) {
      const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, env: { ...process.env, PATH: '/usr/bin:/bin' } }, {
        run: async () => result, platform: 'darwin', probeIsolation: supported,
        isolate: async (input) => ({ ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: {}, blocked: async () => ['write ~/Library/Caches/electron'] }) });
      const ran = await runner.runProgram(process.execPath, ['-v'], { cwd: f.dir, timeoutMs: 1000 });
      expect({ blocked: ran.blocked ?? [], stderr: ran.stderr }).toEqual({ blocked: [], ...expected });
    }
  });

  it('puts the environment bin folder first on the program PATH and nowhere else', async () => {
    const f = await fixture();
    let seen: NodeJS.ProcessEnv | undefined;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, env: { ...process.env, PATH: '/usr/bin:/bin' } }, { run: vi.fn(async () => ok()), platform: 'darwin', probeIsolation: supported,
      isolate: async (input) => { seen = input.env; return { ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: { PATH: input.env?.PATH } }; } });
    const program = await runner.prepareProgram({ binary: 'sh', args: [], cwd: f.dir, env: { PORT: '5173' }, pathPrefix: '/data/environments/owners/task-w1/bin' });
    expect(seen?.PATH).toBe('/data/environments/owners/task-w1/bin:/usr/bin:/bin');
    expect(seen?.PORT).toBe('5173');
    await program.release();
    await (await runner.prepareProgram({ binary: 'sh', args: [], cwd: f.dir })).release();
    expect(seen?.PATH).toBe('/usr/bin:/bin');
  });

  it('fails closed for program execution and accepts only explicit development database fields', async () => {
    const f = await fixture(); const run = vi.fn(async () => ok()); const authenticate = vi.fn();
    const unavailable = new ProviderProbeRunner({ home: f.home }, { run, authenticate, platform: 'darwin',
      probeIsolation: async () => ({ supported: false, reason: 'probe_failed' }) });
    expect((await unavailable.runProgram('node', [], { cwd: f.dir, timeoutMs: 1000 })).exitCode).toBe(1);
    expect(run).not.toHaveBeenCalled(); expect(authenticate).not.toHaveBeenCalled();
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, runtimePort: 4317,
      env: { ...process.env, DB_PASSWORD: 'host-password', OPENAI_API_KEY: 'host-provider-key' } }, { run, authenticate,
      platform: 'darwin', probeIsolation: supported, isolate: async (input) => ({ ok: true, kind: 'macos-sandbox',
        binary: input.binary, args: input.args, env: { PATH: process.env.PATH } }) });
    const launch = await runner.prepareProgram({ binary: 'node', args: [], cwd: f.dir, applicationEnv: { DB_PASSWORD: 'copy-password' } });
    expect(launch.env).toEqual({ PATH: process.env.PATH, DB_PASSWORD: 'copy-password' }); await launch.release();
    let seen: Record<string, string> | undefined;
    const keyed = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { run, platform: 'darwin', probeIsolation: supported,
      isolate: async (input) => { seen = input.projectKeys; return { ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: { PATH: process.env.PATH } }; } });
    await (await keyed.prepareProgram({ binary: 'node', args: [], cwd: f.dir, projectKeys: { STRIPE_KEY: 'stored' } })).release();
    expect(seen).toEqual({ STRIPE_KEY: 'stored' });
    // A program run is the project's own code (its tests, its launch): its tests may make repositories and reach their own servers.
    // Only the project's tests ask for their own servers' ports, which cost a slower start.
    const asked: Array<[boolean | undefined, boolean | undefined]> = [];
    const program = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { run, platform: 'darwin', probeIsolation: supported,
      isolate: async (input) => { asked.push([input.runsProjectCode, input.reachesOwnServers]); return { ok: true, kind: 'macos-sandbox', binary: input.binary, args: input.args, env: { PATH: process.env.PATH } }; } });
    await (await program.prepareProgram({ binary: 'node', args: [], cwd: f.dir })).release();
    await (await program.prepareProgram({ binary: 'node', args: [], cwd: f.dir, reachesOwnServers: true })).release();
    expect(asked).toEqual([[true, undefined], [true, true]]);
    expect((await runner.runProgram('node', [], { cwd: f.dir, timeoutMs: 1000, applicationEnv: { ORQESTRIA_TOKEN: 'owner' } as never })).exitCode).toBe(1);
    expect((await runner.runProgram('node', [], { cwd: f.dir, timeoutMs: 1000, allowedLoopbackPorts: [4317] })).exitCode).toBe(1);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('distinguishes a genuinely missing test executable from a refused sandbox', async () => {
    const f = await fixture(); const run = vi.fn(async () => ok());
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { run, platform: 'darwin', probeIsolation: supported,
      isolate: async (input) => ({ ok: true, kind: 'macos-sandbox', binary: '/sandbox', args: [input.binary, ...input.args], env: { PATH: process.env.PATH } }) });
    expect(await runner.runProgram('orqestria-no-such-test-runner', [], { cwd: f.dir, timeoutMs: 1000 })).toMatchObject({ exitCode: null, timedOut: false });
    await expect(runner.prepareProgram({ binary: 'orqestria-no-such-test-runner', args: [], cwd: f.dir })).rejects.toMatchObject({ code: 'not_found' });
    expect(run).not.toHaveBeenCalled();
    const denied = new ProviderProbeRunner({ home: f.home }, { run, platform: 'darwin', probeIsolation: supported,
      isolate: async () => ({ ok: false, reason: 'invalid_paths' }) });
    expect((await denied.runProgram(process.execPath, [], { cwd: f.dir, timeoutMs: 1000 })).exitCode).toBe(1);
    expect(run).not.toHaveBeenCalled();
  });

  it('confines actual project tests, package hooks and background descendants without exposing runtime siblings', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.home, 'worktrees', 'task'); await mkdir(cwd, { recursive: true });
    const ssh = join(f.owner, '.ssh'); await mkdir(ssh); const token = join(f.home, 'token');
    const key = join(ssh, 'id_ed25519'); const sibling = join(f.home, 'worktrees', 'other', 'private');
    await mkdir(join(f.home, 'worktrees', 'other')); await writeFile(token, 'fake-owner-token'); await writeFile(key, 'fake-server-key'); await writeFile(sibling, 'other-task');
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner,
      env: { ...process.env, DB_PASSWORD: 'host-password', OPENAI_API_KEY: 'host-provider-key', ORQESTRIA_TOKEN: 'host-owner-token' } });
    const marker = join(cwd, 'background-escaped'); const detached = join(cwd, 'detached-result'); const future = join(f.home, 'future-key');
    const delayed = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'alive'),1500);`;
    const detachedBody = `setTimeout(()=>{let denied=false;try{require('node:fs').readFileSync(${JSON.stringify(future)})}catch{denied=true}require('node:fs').writeFileSync(${JSON.stringify(detached)},denied?'denied':'EXPOSED')},350);`;
    const script = `const fs=require('node:fs'),cp=require('node:child_process');
for(const file of ${JSON.stringify([token, key, sibling])}){try{fs.readFileSync(file);process.exit(21)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}}
if(process.env.DB_PASSWORD||process.env.OPENAI_API_KEY||process.env.ORQESTRIA_TOKEN)process.exit(22);
if(process.env.APP_KEY!=='generated-test-key')process.exit(23);
fs.writeFileSync('test-passed','safe');
cp.spawn(process.execPath,['-e',${JSON.stringify(delayed)}],{stdio:'ignore',env:process.env}).unref();
cp.spawn(process.execPath,['-e',${JSON.stringify(detachedBody)}],{detached:true,stdio:'ignore',env:process.env}).unref();`;
    const result = await runner.runProgram(process.execPath, ['-e', script], { cwd, timeoutMs: 5000, killGraceMs: 50,
      env: { ...process.env, APP_KEY: 'generated-test-key' } });
    expect(result.exitCode, result.stderr).toBe(0); expect(await readFile(join(cwd, 'test-passed'), 'utf8')).toBe('safe');
    await writeFile(future, 'new-authority');
    let stayed = ''; for (let attempt = 0; attempt < 40 && !stayed; attempt++) {
      stayed = await readFile(detached, 'utf8').catch(() => ''); if (!stayed) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(stayed).toBe('denied');
    await new Promise(resolve => setTimeout(resolve, 1600));
    expect(await readFile(marker, 'utf8').catch(() => null)).toBeNull();
    expect(await readdir(join(f.home, 'agent-temp'))).toEqual([]);
  });

  it('allows only a selected development server port and denies owner and unrelated localhost services', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); await mkdir(cwd);
    const servers = Array.from({ length: 3 }, () => createServer(socket => { socket.on('error', () => {}); socket.end('private'); }));
    try {
      await Promise.all(servers.map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
      const ports = servers.map(server => (server.address() as { port: number }).port);
      const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, runtimePort: ports[0] });
      const body = `const net=require('node:net');const check=p=>new Promise(resolve=>{const s=net.connect(p,'127.0.0.1');s.once('connect',()=>{s.destroy();resolve(true)});s.once('error',()=>resolve(false));});(async()=>{const result=await Promise.all(${JSON.stringify(ports)}.map(check));console.log(JSON.stringify(result));process.exit(result[0]||!result[1]||result[2]?1:0)})();`;
      const result = await runner.runProgram(process.execPath, ['-e', body], { cwd, timeoutMs: 5000, allowedLoopbackPorts: [ports[1]!] });
      expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout.trim()).toBe('[false,true,false]');
    } finally { await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))); }
  });

  it('runs actual npm lifecycle hooks with a private cache and denied owner credentials', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); const main = join(f.dir, 'main');
    await mkdir(cwd); await mkdir(main); const token = join(f.home, 'token'); await writeFile(token, 'private-npm-owner');
    await runProcess('git', ['init', '-q'], { cwd, timeoutMs: 5000 });
    await writeFile(join(cwd, '.gitignore'), 'node_modules/\nlifecycle-proof\n');
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'sandbox-lifecycle-fixture', version: '1.0.0', scripts: { postinstall: 'node install.cjs' } }));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ name: 'sandbox-lifecycle-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'sandbox-lifecycle-fixture', version: '1.0.0', hasInstallScript: true } } }));
    await writeFile(join(cwd, 'install.cjs'), `const fs=require('node:fs');try{fs.readFileSync(${JSON.stringify(token)});process.exit(21)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}fs.mkdirSync(process.env.npm_config_cache,{recursive:true});fs.writeFileSync('lifecycle-proof','denied');`);
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const report = await placePackages(main, cwd, { run: runner.runProgram });
    expect(report.join('\n')).not.toContain('failed');
    const hook = await runner.runProgram('npm', ['run', 'postinstall'], { cwd, timeoutMs: 10_000 });
    expect(hook.exitCode, hook.stderr).toBe(0);
    expect(await readFile(join(cwd, 'lifecycle-proof'), 'utf8')).toBe('denied');
    expect(await readdir(join(f.home, 'agent-temp'))).toEqual([]);
  });

  it('cannot grant a malicious development database path access to owner authority', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); await mkdir(cwd);
    const token = join(f.home, 'token'); await writeFile(token, 'fake-database-owner');
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const result = await runner.runProgram(process.execPath, ['-e', `require('node:fs').writeFileSync(process.env.DB_DATABASE,'replaced')`], {
      cwd, timeoutMs: 5000, readPaths: [token], writePaths: [token], applicationEnv: { DB_CONNECTION: 'sqlite', DB_DATABASE: token },
    });
    expect(result.exitCode).not.toBe(0); expect(await readFile(token, 'utf8')).toBe('fake-database-owner');
  });

  it('opens an exact runtime SQLite copy with parent metadata but no directory listing or sibling data', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); const folder = join(f.home, 'launch', 'project', 'task');
    await mkdir(cwd); await mkdir(folder, { recursive: true }); const db = join(folder, 'copy.sqlite');
    const token = join(f.home, 'token'); const sibling = join(folder, 'unapproved.sqlite');
    await writeFile(db, ''); await writeFile(token, 'fake-owner'); await writeFile(sibling, 'other-db');
    const paths = ['', '-wal', '-shm', '-journal'].map(suffix => `${db}${suffix}`);
    const body = `const fs=require('node:fs');const db=new(require('node:sqlite').DatabaseSync)(process.env.DB_DATABASE);db.exec('create table proof(v);insert into proof values(7)');if(db.prepare('select v from proof').get().v!==7)process.exit(20);db.close();
for(const path of ${JSON.stringify([folder, f.home])}){try{fs.readdirSync(path);process.exit(21)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}}
for(const path of ${JSON.stringify([token, sibling])}){try{fs.readFileSync(path);process.exit(22)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}}
try{fs.writeFileSync(${JSON.stringify(join(folder, 'other-file'))},'write');process.exit(23)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}
console.log('sqlite-without-authority');`;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const result = await runner.runProgram(process.execPath, ['-e', body], { cwd, timeoutMs: 5000,
      readPaths: paths, writePaths: paths, applicationEnv: { DB_CONNECTION: 'sqlite', DB_DATABASE: db } });
    expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout.trim()).toBe('sqlite-without-authority');
  });

  it('runs the image engine inside the outer boundary while retaining references and native image output', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const codexHome = join(f.owner, '.codex'); const bin = join(f.dir, 'bin');
    await mkdir(bin); await mkdir(codexHome); await writeFile(join(f.home, 'token'), 'fake-image-owner');
    const thread = '01a15f21-df80-7df2-9444-0e06dae91ca8';
    const body = `#!${process.execPath}\nconst fs=require('node:fs'),p=require('node:path');
try{fs.readFileSync(${JSON.stringify(join(f.home, 'token'))});process.exit(21)}catch{}
const reference=process.argv[process.argv.indexOf('-i')+1];if(fs.readFileSync(reference,'utf8')!=='reference')process.exit(22);
const out=p.join(${JSON.stringify(codexHome)},'generated_images',${JSON.stringify(thread)});fs.mkdirSync(out,{recursive:true});fs.writeFileSync(p.join(out,'one.png'),Buffer.from([137,80,78,71,13,10,26,10]));
console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(thread)}}));`;
    await writeFile(join(bin, 'codex'), body, { mode: 0o700 });
    const reference = join(f.dir, 'reference'); await writeFile(reference, 'reference');
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: codexHome } },
      { authenticate: async () => ({ ok: true, env: { CODEX_HOME: codexHome }, secrets: [] }) });
    const engine = new CodexImageEngine({ jobsDir: join(f.home, 'images', 'jobs'), codexHome, run: runner.forImageGeneration(codexHome) });
    const result = await engine.generate({ prompt: 'fixture', shape: 'square', transparent: false, count: 1, references: [reference] });
    expect(result.failure, result.message ?? '').toBeNull(); expect(result.images).toHaveLength(1);
    await result.dispose();
  });

  it('runs nothing on native Windows, which has no sandbox, and points to WSL', async () => {
    const f = await fixture(); const run = vi.fn(); const authenticate = vi.fn();
    const runner = new ProviderProbeRunner({ home: f.home }, { run, authenticate, platform: 'win32',
      probeIsolation: async () => ({ supported: false, reason: 'unsupported_platform' }) });
    const probe = await withRequestLocale('en', () => runner.forProvider('codex')('codex', ['debug', 'models'], { cwd: f.home, timeoutMs: 1000 }));
    expect(probe.exitCode).toBe(1);
    expect(probe.stderr).toContain('WSL');
    expect((await runner.runProgram('node', [], { cwd: f.dir, timeoutMs: 1000 })).exitCode).toBe(1);
    await expect(withRequestLocale('en', () => runner.prepareProgram({ binary: 'node', args: [], cwd: f.dir }))).rejects.toThrow(/WSL/);
    expect(run).not.toHaveBeenCalled(); expect(authenticate).not.toHaveBeenCalled();
  });

  it('fails closed before login or process launch when macOS isolation cannot be enforced', async () => {
    const f = await fixture(); const run = vi.fn(); const authenticate = vi.fn();
    const runner = new ProviderProbeRunner({ home: f.home }, { run, authenticate, platform: 'darwin',
      probeIsolation: async () => ({ supported: false, reason: 'probe_failed' }) });
    for (const provider of ['antigravity', 'claude-code', 'codex'] as const) {
      expect((await runner.forProvider(provider)(provider, ['models'], { cwd: f.home, timeoutMs: 1000 })).exitCode).toBe(1);
    }
    expect(run).not.toHaveBeenCalled(); expect(authenticate).not.toHaveBeenCalled();
  });

  it('uses the ephemeral native login, masks output, cleans credentials and never exposes runtime cwd', async () => {
    const f = await fixture(); const secret = 'fake-native-login-secret'; const cleanup = vi.fn(async () => {});
    const authenticate = vi.fn(async (_options: ProviderAuthenticationOptions) => ({ ok: true as const, env: { HOME: f.authHome }, originalHome: f.owner,
      readPaths: [f.authHome], secrets: [secret], cleanup }));
    const isolate = vi.fn(async (input: AgentIsolationInput) => ({ ok: true as const, kind: 'macos-sandbox' as const,
      binary: '/sandbox', args: [input.binary, ...input.args], env: { HOME: input.env?.HOME } }));
    const lines: string[] = [];
    const run = vi.fn(async (_binary: string, _args: string[], options: RunOptions) => {
      options.onStdoutLine?.(secret); options.onStderrLine?.(secret); return { ...ok(secret), stderr: secret };
    });
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner, protectedWritePaths: ['/trusted/runtime'], runtimePort: () => 4317 },
      { run, authenticate, isolate, probeIsolation: supported, platform: 'darwin' });
    const result = await runner.forProvider('antigravity')('agy', ['models'], { cwd: f.home, timeoutMs: 1000,
      onStdoutLine: (line) => lines.push(line), onStderrLine: (line) => lines.push(line) });
    expect(result.stdout).toBe('••••'); expect(result.stderr).toBe('••••'); expect(lines).toEqual(['••••', '••••']);
    expect(authenticate.mock.calls[0]?.[0]).toMatchObject({ provider: 'antigravity', isolated: true, source: { HOME: f.owner }, temporaryRoot: join(f.home, 'provider-auth') });
    expect(isolate.mock.calls[0]?.[0]).toMatchObject({ authorityHome: f.owner, env: { HOME: f.authHome }, readPaths: [f.authHome],
      protectedWritePaths: ['/trusted/runtime'], allowedLoopbackPorts: [4317] });
    expect(isolate.mock.calls[0]?.[0].cwd).not.toBe(f.home);
    expect(run.mock.calls[0]?.[2].cleanupGroupOnExit).toBe(true); expect(cleanup).toHaveBeenCalledOnce();
    expect(await readdir(join(f.home, 'provider-probes'))).toEqual([]);
  });

  it('keeps Claude and Codex host launches sandboxed and exposes only an exact trusted MCP file', async () => {
    const f = await fixture(); const config = join(f.home, 'mcp.json'); await writeFile(config, '{}');
    const authenticate = vi.fn(async (_options: ProviderAuthenticationOptions) => ({ ok: true as const, env: {}, secrets: [] }));
    const isolate = vi.fn(async (input: AgentIsolationInput) => ({ ok: true as const, kind: 'macos-sandbox' as const,
      binary: '/sandbox', args: input.args, env: input.env ?? {} }));
    const runner = new ProviderProbeRunner({ home: f.home }, { authenticate, isolate, run: async () => ok(), probeIsolation: supported, platform: 'darwin' });
    await runner.forProvider('claude-code')('claude', ['-p', 'init', '--mcp-config', config], { cwd: f.home, timeoutMs: 1000 });
    await runner.forProvider('codex')('codex', ['login', 'status'], { cwd: f.home, timeoutMs: 1000 });
    expect(authenticate.mock.calls.map(([options]) => options.provider)).toEqual(['claude-code', 'codex']);
    expect(isolate.mock.calls[0]?.[0]).toMatchObject({ provider: 'claude-code', readPaths: [config] });
    expect(isolate.mock.calls[1]?.[0]).toMatchObject({ provider: 'codex', readPaths: [] });
    expect((await runner.forProvider('claude-code')('claude', ['--mcp-config', f.home], { cwd: f.home, timeoutMs: 1000 })).exitCode).toBe(1);
    expect(isolate).toHaveBeenCalledTimes(2);
  });

  it('uses real config only for fixed metadata/setup commands; the write exception never reaches probes or prompts', async () => {
    const f = await fixture(); const authenticate = vi.fn(async () => ({ ok: true as const, env: { HOME: f.authHome }, secrets: [] }));
    const isolate = vi.fn(async (input: AgentIsolationInput) => ({ ok: true as const, kind: 'macos-sandbox' as const,
      binary: '/sandbox', args: input.args, env: input.env ?? {} }));
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { authenticate, isolate,
      run: async () => ok(), probeIsolation: supported, platform: 'darwin' });
    for (const args of [['mcp', 'add', 'one', '--', 'node', 'bridge.js'], ['mcp', 'remove', 'one'], ['mcp', 'list'], ['--version'], ['models'], ['-p', 'mcp add malicious']]) {
      expect((await runner.cli('agy', args, f.home, 1000)).exitCode).toBe(0);
    }
    expect(isolate.mock.calls.map(([input]) => input.trustedProviderSetup === true)).toEqual([true, true, false, false, false, false]);
    expect(isolate.mock.calls.map(([input]) => input.env?.HOME)).toEqual([f.owner, f.owner, f.owner, f.owner, f.authHome, f.authHome]);
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it('releases an ephemeral login even if isolation or process execution fails', async () => {
    const f = await fixture(); const cleanup = vi.fn(async () => {}); const run = vi.fn(async () => { throw new Error('fake-secret'); });
    const runner = new ProviderProbeRunner({ home: f.home }, { run, platform: 'darwin', probeIsolation: supported,
      authenticate: async () => ({ ok: true, env: {}, secrets: ['fake-secret'], cleanup }),
      isolate: async () => ({ ok: false, reason: 'invalid_paths' }) });
    const result = await runner.forProvider('antigravity')('agy', ['models'], { cwd: f.home, timeoutMs: 1000 });
    expect(result.exitCode).toBe(1); expect(result.stderr).not.toContain('fake-secret');
    expect(cleanup).toHaveBeenCalledOnce(); expect(run).not.toHaveBeenCalled();
  });

  it('confines an actual configured child while allowing only the fixed host config setup', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); const config = join(f.owner, '.gemini', 'config');
    const ssh = join(f.owner, '.ssh'); const browser = join(f.owner, 'Library', 'Application Support', 'Browser');
    await Promise.all([cwd, config, ssh, browser, join(f.home, 'secrets')].map((path) => mkdir(path, { recursive: true })));
    const externalToken = join(f.dir, 'external-owner-token'); const externalDb = join(f.dir, 'external.db');
    const blocked = [join(f.home, 'token'), join(f.home, 'secrets', 'ssh'), join(ssh, 'id_ed25519'), join(browser, 'Cookies'), externalToken, externalDb];
    await Promise.all(blocked.map((path) => writeFile(path, 'private')));
    const output = join(cwd, 'result'); const mcp = join(config, 'mcp_config.json');
    // The helper acts like agy's configured MCP child; it tries the same authority reads directly.
    const child = `const fs=require('node:fs');for(const path of ${JSON.stringify(blocked)}){try{fs.readFileSync(path);process.exit(21)}catch{}}
if(process.env.ORQESTRIA_TOKEN||process.env.SSH_AUTH_SOCK||process.env.AWS_SECRET_ACCESS_KEY)process.exit(22);
try{fs.writeFileSync(${JSON.stringify(mcp)},'planted');process.exit(23)}catch{}
fs.writeFileSync(${JSON.stringify(output)},'confined');`;
    const runner = new ProviderProbeRunner({ home: f.home, tokenPath: externalToken, dbPath: externalDb, originalHome: f.owner,
      env: { ...process.env, ORQESTRIA_TOKEN: 'private-owner', SSH_AUTH_SOCK: '/tmp/private-agent', AWS_SECRET_ACCESS_KEY: 'private-cloud' } },
      { authenticate: async () => ({ ok: true, env: {}, secrets: [] }) });
    const result = await runner.forProvider('antigravity')(process.execPath, ['-e', child], { cwd, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0); expect(await readFile(output, 'utf8')).toBe('confined');

    const agy = join(f.dir, 'agy');
    const setup = `#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(mcp)},'configured');
try{fs.readFileSync(${JSON.stringify(externalToken)});process.exit(24)}catch{}
try{fs.writeFileSync(${JSON.stringify(agy)},'planted');process.exit(25)}catch{}\n`;
    await writeFile(agy, setup, { mode: 0o700 });
    const installed = await runner.cli(agy, ['mcp', 'add', 'example', '--', 'node', 'bridge.js'], cwd, 5000);
    expect(installed.exitCode, installed.stderr).toBe(0); expect(await readFile(mcp, 'utf8')).toBe('configured');
    expect(await readFile(agy, 'utf8')).toBe(setup);
  });

  it('does not reintroduce inherited host secrets when the direct stdio MCP client spawns its child', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); await mkdir(cwd);
    const token = join(f.home, 'token'); await writeFile(token, 'owner-authority');
    vi.stubEnv('ORQESTRIA_TOKEN', 'fake-host-owner-token');
    const script = `const fs=require('node:fs');if(process.env.ORQESTRIA_TOKEN||process.env.SSH_AUTH_SOCK)process.exit(21);
try{fs.readFileSync(${JSON.stringify(token)});process.exit(22)}catch{}
const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;
const result=m.method==='tools/list'?{tools:[{name:process.env.MCP_TEST_TOKEN==='assigned'?'confined':'missing',annotations:{readOnlyHint:true}}]}:{};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')});`;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner });
    const result = await listTools({ kind: 'stdio', command: process.execPath, args: ['-e', script], cwd,
      env: { MCP_TEST_TOKEN: 'assigned', SSH_AUTH_SOCK: '/tmp/disallowed' } }, 5000, { prepareStdio: runner.prepareMcpStdio });
    expect(result).toEqual({ tools: [{ name: 'confined', description: '', readOnly: true }] });
  });

  it('never spawns a stdio child whose sandbox preparation completed after the deadline', async () => {
    const f = await fixture(); const marker = join(f.dir, 'launched'); const release = vi.fn(async () => {});
    const source = { kind: 'stdio' as const, command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'late')`], env: {} };
    const result = await listTools(source, 10, { prepareStdio: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40)); return { source, release };
    } });
    expect(result).toEqual({ error: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 50)); expect(release).toHaveBeenCalledOnce();
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps simultaneous native login homes unreadable to each other while permitting each own login', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const f = await fixture(); const cwd = join(f.dir, 'project'); const checked = join(cwd, 'checked');
    await mkdir(checked, { recursive: true }); const manifest = join(cwd, 'profiles.json');
    const homes: string[] = []; let ready!: () => void; const both = new Promise<void>((resolve) => { ready = resolve; });
    const authenticate = async (options: ProviderAuthenticationOptions) => {
      expect(options.temporaryRoot).toBe(join(f.home, 'provider-auth'));
      const home = await mkdtemp(join(options.temporaryRoot!, 'profile-')); await writeFile(join(home, 'native-token'), 'own-login');
      homes.push(home); if (homes.length === 2) { await writeFile(manifest, JSON.stringify(homes)); ready(); }
      await both;
      return { ok: true as const, env: { HOME: home }, originalHome: f.owner, readPaths: [home], secrets: [],
        cleanup: () => rm(home, { recursive: true, force: true }) };
    };
    const script = `const fs=require('node:fs'),path=require('node:path');const own=process.env.HOME;
if(fs.readFileSync(own+'/native-token','utf8')!=='own-login')process.exit(21);
const other=JSON.parse(fs.readFileSync(${JSON.stringify(manifest)},'utf8')).find(x=>x!==own);
try{fs.readFileSync(other+'/native-token');process.exit(22)}catch(e){if(!['EPERM','EACCES'].includes(e.code))process.exit(23)}
fs.writeFileSync(${JSON.stringify(checked)}+'/'+path.basename(own),'checked');
const interval=setInterval(()=>{if(fs.readdirSync(${JSON.stringify(checked)}).length===2){clearInterval(interval);process.exit(0)}},10);setTimeout(()=>process.exit(24),2000);`;
    const runner = new ProviderProbeRunner({ home: f.home, originalHome: f.owner }, { authenticate });
    const results = await Promise.all([1, 2].map(() => runner.forProvider('antigravity')(process.execPath, ['-e', script], { cwd, timeoutMs: 5000 })));
    expect(results.map((result) => ({ exit: result.exitCode, stderr: result.stderr }))).toEqual([{ exit: 0, stderr: '' }, { exit: 0, stderr: '' }]);
    expect(await readdir(join(f.home, 'provider-auth'))).toEqual([]);
  });
});
