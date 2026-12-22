import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { probeAgentIsolation } from '@orqestria/providers';
import { ProviderProbeRunner } from '../src/execution/providerProbe.ts';
import { pendingMigrations } from '../src/launch/gitSteps.ts';
import { programAccess, projectEnvironment } from '../src/launch/programs.ts';
import { ServiceProcess, runStep } from '../src/launch/supervisor.ts';
import { freePort, isPreviewAddress, runPreview } from '../src/preview.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

const dirs: string[] = [];
const services: ServiceProcess[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); for (const dir of dirs.splice(0)) cleanup(dir); vi.unstubAllEnvs(); });
const temporary = () => { const dir = scratchDir(); dirs.push(dir); return dir; };

it('resolves project dotenv references before capturing database authority', () => {
  const dir = temporary(); vi.stubEnv('USER', 'preview_owner');
  writeFileSync(join(dir, '.env'), 'DB_CONNECTION=pgsql\nDB_DATABASE=demo\nDB_USERNAME="${USER}"\nDB_PASSWORD=${LOCAL_PASSWORD}\nLOCAL_PASSWORD=project-secret\n');
  const env = projectEnvironment(dir);
  expect(env.get('DB_USERNAME')).toBe('preview_owner');
  expect(programAccess(dir, {}, undefined, { env, repoPath: dir }).applicationEnv?.DB_PASSWORD).toBe('project-secret');
});

it('rejects unresolved and cyclic references without leaking values or selecting host secrets', () => {
  const dir = temporary(); vi.stubEnv('ORQESTRIA_TOKEN', 'host-secret');
  for (const content of ['DB_PASSWORD=${ORQESTRIA_TOKEN}', 'DB_PASSWORD=secret-${MISSING_PREVIEW_TEST_VAR}', 'DB_PASSWORD=${NEXT}\nNEXT=${DB_PASSWORD}', 'DB_PASSWORD=${MISSING:-fallback}']) {
    writeFileSync(join(dir, '.env'), content);
    expect(() => projectEnvironment(dir)).toThrow(/environment variable/i);
    try { projectEnvironment(dir); } catch (error) { expect(String(error)).not.toMatch(/host-secret|secret-|fallback/); }
  }
});

it('preserves single quotes, escaped dollars, empty definitions and literal commands', () => {
  const dir = temporary(); vi.stubEnv('USER', 'host-user');
  writeFileSync(join(dir, '.env'), 'USER=\nDB_USERNAME=${USER}\nDB_PASSWORD=\'${NOT_DEFINED}\'\nESCAPED="\\${NOT_DEFINED}"\nCOMMAND=$(touch /tmp/must-not-run)\n');
  const env = projectEnvironment(dir);
  expect(env.get('DB_USERNAME')).toBe('');
  expect(env.get('DB_PASSWORD')).toBe('${NOT_DEFINED}');
  expect(env.get('ESCAPED')).toBe('${NOT_DEFINED}');
  expect(env.get('COMMAND')).toBe('$(touch /tmp/must-not-run)');
});

it('selects only explicit project DB fields, local database ports and precise SQLite files', () => {
  const dir = temporary(); vi.stubEnv('DB_PASSWORD', 'host-secret');
  expect(programAccess(dir, { app: 5200 })).toEqual({ allowedLoopbackPorts: [5200], applicationEnv: {} });
  writeFileSync(join(dir, '.env'), 'DB_CONNECTION=pgsql\nDB_HOST=127.0.0.1\nDB_PORT=5544\nDB_DATABASE=demo\nDB_PASSWORD=project-secret\nORQESTRIA_TOKEN=never\n');
  expect(programAccess(dir, { app: 5200 }).allowedLoopbackPorts).toEqual([5200]);
  const authority = { env: projectEnvironment(dir), repoPath: dir };
  const selected = programAccess(dir, { app: 5200 }, undefined, authority);
  expect(selected.allowedLoopbackPorts).toEqual([5200, 5544]);
  expect(selected.applicationEnv?.DB_PASSWORD).toBe('project-secret'); expect(JSON.stringify(selected)).not.toMatch(/host-secret|ORQESTRIA_TOKEN/);
  writeFileSync(join(dir, '.env'), 'DB_CONNECTION=pgsql\nDB_HOST=127.0.0.1\nDB_PORT=9222\nDB_DATABASE=changed\n');
  expect(programAccess(dir, { app: 5200 }, undefined, authority)).toEqual(selected);
  writeFileSync(join(dir, '.env'), 'DB_CONNECTION=sqlite\nDB_DATABASE=data.sqlite\n');
  expect(programAccess(dir, { app: 5200 }).writePaths).toEqual(['', '-wal', '-shm', '-journal'].map(suffix => join(dir, `data.sqlite${suffix}`)));
});

it('does not grant SQLite aliases or paths outside the workspace, except a host planned copy', () => {
  const dir = temporary(); const owner = temporary(); const startup = join(owner, '.zshrc'); writeFileSync(startup, 'private');
  const select = (file: string) => { writeFileSync(join(dir, '.env'), `DB_CONNECTION=sqlite\nDB_DATABASE=${file}\n`); return programAccess(dir, { app: 5200 }); };
  expect(select(startup).writePaths).toBeUndefined();
  symlinkSync(startup, join(dir, 'symlink')); expect(select('symlink').writePaths).toBeUndefined();
  linkSync(startup, join(dir, 'hardlink')); expect(select('hardlink').writePaths).toBeUndefined();
  mkdirSync(join(owner, 'launch')); const copy = join(owner, 'launch/copy.sqlite');
  const authority = { env: new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', 'data.sqlite']]), repoPath: dir, copyName: copy, copyRoot: owner };
  expect(programAccess(dir, { app: 5200 }, undefined, authority).writePaths).toEqual(['', '-wal', '-shm', '-journal'].map(suffix => `${copy}${suffix}`));
});

it('lets a confined launch write only its exact host-planned SQLite copy', async () => {
  if (!(await probeAgentIsolation()).supported) return;
  const dir = temporary(); const repo = join(dir, 'project'); const home = join(dir, 'runtime'); const owner = join(dir, 'owner');
  mkdirSync(repo); mkdirSync(home); mkdirSync(owner); const copy = join(home, 'launch/project/task/copy.sqlite'); mkdirSync(join(home, 'launch/project/task'), { recursive: true });
  writeFileSync(copy, '');
  const access = programAccess(repo, {}, undefined, { env: new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', 'source.sqlite']]), repoPath: repo, copyName: copy, copyRoot: home });
  expect(access.applicationEnv?.DB_DATABASE).toBe(copy);
  expect(access.writePaths).toEqual(['', '-wal', '-shm', '-journal'].map(suffix => `${copy}${suffix}`));
  const programs = new ProviderProbeRunner({ home, originalHome: owner }); const lines: string[] = [];
  const result = await runStep({ argv: [process.execPath, '-e', "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.DB_DATABASE);db.exec('CREATE TABLE fixture(id INTEGER);INSERT INTO fixture VALUES(1)');db.close()"], cwd: repo, env: {}, timeoutMs: 5000, signal: new AbortController().signal, onLine: line => lines.push(line), programs, access });
  expect(result.ok, lines.join('\n')).toBe(true); expect(existsSync(copy)).toBe(true);
});

it('routes steps and migration checks through the injected runner with their narrow access', async () => {
  const runProgram = vi.fn(async () => ({ exitCode: 0, signal: null, stdout: 'pending\npending\n', stderr: '', durationMs: 1, timedOut: false, cancelled: false, truncated: false }));
  const programs = { runProgram };
  expect((await runStep({ argv: ['fixture', 'setup'], cwd: '/fixture', env: { PORT: '5200' }, timeoutMs: 1000, signal: new AbortController().signal, onLine: () => {}, programs, access: { allowedLoopbackPorts: [5200] } })).ok).toBe(true);
  expect(await pendingMigrations('/fixture', { run: ['fixture', 'status'], pattern: '^pending$' }, programs, { allowedLoopbackPorts: [5544] })).toBe(2);
  expect(runProgram.mock.calls[0]).toMatchObject(['fixture', ['setup'], { allowedLoopbackPorts: [5200], cleanupGroupOnExit: true }]);
  expect(runProgram.mock.calls[1]).toMatchObject(['fixture', ['status'], { allowedLoopbackPorts: [5544] }]);
});

it('starts only the prepared service command and releases the boundary after its group is stopped', async () => {
  const release = vi.fn(async () => {}); const port = await freePort(); const dir = temporary();
  const prepareProgram = vi.fn(async () => ({ binary: process.execPath, args: ['-e', "console.log('prepared');setInterval(()=>{},1000)"], cwd: dir, env: {}, release }));
  const lines: string[] = [];
  const service = await ServiceProcess.start({ id: 'fixture', argv: ['must-not-run'], cwd: dir, env: {}, onLine: line => lines.push(line), onExit: () => {}, programs: { prepareProgram }, access: { allowedLoopbackPorts: [port] }, expectedPort: port });
  services.push(service);
  await service.waitReady({ log: '^prepared$' }, { url: null, port, timeoutMs: 3000, signal: new AbortController().signal });
  expect(lines).toContain('prepared'); expect(release).not.toHaveBeenCalled();
  await service.stop(); await service.stop(); expect(release).toHaveBeenCalledOnce();
  expect(prepareProgram).toHaveBeenCalledWith(expect.objectContaining({ binary: 'must-not-run', allowedLoopbackPorts: [port] }));
  expect(isPreviewAddress(`http://localhost:${port + 1}`, port)).toBe(false);
  expect(isPreviewAddress(`http://evil.example:${port}`, port)).toBe(false);
});

it('runs preview setup and its live localhost server inside the actual boundary', async () => {
  if (!(await probeAgentIsolation()).supported) return;
  const dir = temporary(); const repo = await makeRepo(dir); const home = join(dir, 'runtime'); const owner = join(dir, 'owner');
  mkdirSync(home); mkdirSync(join(owner, '.ssh'), { recursive: true });
  const token = join(home, 'token'); const key = join(owner, '.ssh/id_ed25519'); const startup = join(owner, '.zshrc'); const gitConfig = join(repo, '.git/config');
  writeFileSync(token, 'fake-owner-token'); writeFileSync(key, 'fake-private-key'); writeFileSync(startup, 'unchanged');
  const beforeGit = readFileSync(gitConfig, 'utf8');
  const script = `import{readFileSync,writeFileSync}from'node:fs';import{createServer}from'node:http';
const blocked=f=>{try{f();return false}catch{return true}};
const result={token:blocked(()=>readFileSync(${JSON.stringify(token)})),key:blocked(()=>readFileSync(${JSON.stringify(key)})),startup:blocked(()=>writeFileSync(${JSON.stringify(startup)},'bad')),git:blocked(()=>writeFileSync(${JSON.stringify(gitConfig)},'bad')),inherited:process.env.AWS_SECRET_ACCESS_KEY===undefined};
const port=Number(process.env.PORT);createServer((q,s)=>s.end(JSON.stringify(result))).listen(port,'127.0.0.1',()=>console.log('http://localhost:'+port));`;
  writeFileSync(join(repo, 'fixture.mjs'), script);
  const programs = new ProviderProbeRunner({ home, originalHome: owner, tokenPath: token, env: { ...process.env, AWS_SECRET_ACCESS_KEY: 'fake-host-secret' } });
  let result: unknown;
  const outcome = await runPreview({ settings: { command: [process.execPath, 'fixture.mjs'], setup: [process.execPath, '-e', `require('node:fs').writeFileSync('setup-ran','yes')`], url: 'http://127.0.0.1:{port}', paths: ['/'], mobile: false, readyTimeoutMs: 5000, source: 'settings' }, cwd: repo, repoPath: repo, screens: [], signal: new AbortController().signal, programs, dataDir: home,
    capture: async ({ baseUrl }) => { result = await fetch(baseUrl).then(response => response.json()); return []; } });
  expect(outcome.error, outcome.log).toBeNull();
  expect(result).toEqual({ token: true, key: true, startup: true, git: true, inherited: true });
  expect(readFileSync(startup, 'utf8')).toBe('unchanged'); expect(readFileSync(gitConfig, 'utf8')).toBe(beforeGit);
  expect(existsSync(join(repo, 'setup-ran'))).toBe(false);
  expect(await fetch(outcome.url!).then(() => true, () => false)).toBe(false);
});
