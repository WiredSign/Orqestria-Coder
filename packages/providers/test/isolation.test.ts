import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { access, link, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCode } from '../src/adapters/claude.ts';
import { codex } from '../src/adapters/codex.ts';
import { cheapModelOf, redact } from '../src/index.ts';
const NON_INTERACTIVE = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };
import { allowedProjectKey, cliUpdaterOff, desktopAppRefusals, isolateAgentCommand, isolatedAgentEnvironment, macAgentSandboxProfile, probeAgentIsolation, protectedAgentFilesSafe, sandboxRefusal } from '../src/isolation.ts';
import { runProcess } from '../src/process.ts';
import { prepareProviderAuthentication } from '../src/providerAuth.ts';
import { parseJsonLines } from '../src/stream.ts';
const dirs: string[] = [];
/** The person's own environment only, as the app has it: no variables of whatever runs the tests (another Claude Code, say). */
const plainEnv = Object.fromEntries(['HOME', 'PATH', 'USER', 'SHELL', 'LANG'].flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
/** Paid live requests require explicit opt-in; being installed and signed in is not consent to spend. */
const resolvesNames = await lookup('example.com').then(() => true, () => false);
const liveProviderTests = process.env.ORQESTRIA_LIVE_PROVIDER_TESTS === '1';
const signedIn = async (binary: string, args: string[], adapter: typeof codex) => process.platform === 'darwin'
  && await runProcess(binary, args, { cwd: tmpdir(), env: plainEnv, timeoutMs: 15_000 })
    .then((run) => adapter.parseAuth(run.stdout.trim() ? run.stdout : run.stderr, run.exitCode).state === 'logged_in', () => false);
const codexSignedIn = liveProviderTests && await signedIn('codex', ['login', 'status'], codex);
const claudeSignedIn = liveProviderTests && await signedIn('claude', ['auth', 'status', '--json'], claudeCode);
const failureDiagnostics = (stdout: string, stderr: string, secrets: string[] = []) => {
  const masked = secrets.filter(Boolean).reduce((output, secret) => output.replaceAll(secret, '<credential>'), `${stdout}\n${stderr}`);
  return redact(masked).slice(-2000);
};
afterEach(async () => {
  const finished = dirs.splice(0);
  if (process.env.ORQESTRIA_KEEP_TEST_FIXTURES !== '1') await Promise.all(finished.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('managed SSH operating-system isolation', () => {
  it('gives an actual CLI child package lifecycle writable private caches without global profile writes', async (context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-cli-package-caches-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work');
    await Promise.all([owner, runtime, cwd].map((path) => mkdir(path)));
    const globalCache = join(owner, '.npm', 'owner-cache');
    await mkdir(join(owner, '.npm')); await writeFile(globalCache, 'unchanged');
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'private-cache-fixture', version: '1.0.0', scripts: { postinstall: 'node install.cjs' } }));
    await writeFile(join(cwd, 'install.cjs'), `const fs=require('node:fs'),path=require('node:path');
for(const key of ['npm_config_cache','npm_config_devdir','YARN_CACHE_FOLDER','COMPOSER_HOME','COMPOSER_CACHE_DIR','PIP_CACHE_DIR','GOCACHE']){
  const folder=process.env[key];if(!folder||!folder.startsWith(process.env.TMPDIR+path.sep))throw new Error('missing private cache: '+key);
  fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'lifecycle-proof'),'written');
}
try{fs.writeFileSync(${JSON.stringify(globalCache)},'changed');process.exit(71)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}
fs.writeFileSync('lifecycle-proof','private caches only');`);
    // A provider CLI invokes a package lifecycle through its shell: it gets the same prepared environment as its children.
    const command = await isolateAgentCommand({ binary: process.execPath,
      args: ['-e', "const cp=require('node:child_process');const result=cp.spawnSync('npm',['run','postinstall','--silent'],{stdio:'inherit'});process.exit(result.status??72)"],
      cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], provider: 'codex', runsProjectCode: true,
      env: { ...process.env, HOME: owner } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
      expect(result.exitCode, failureDiagnostics(result.stdout, result.stderr)).toBe(0);
      expect(command.env.HOME).toBe(owner);
      expect(await readFile(join(cwd, 'lifecycle-proof'), 'utf8')).toBe('private caches only');
      expect(await readFile(globalCache, 'utf8')).toBe('unchanged');
    } finally { await command.cleanup?.(); }
  });

  it('allowlists inherited variables and only admits explicit narrow MCP capabilities', () => {
    const env = isolatedAgentEnvironment({ HOME: '/home/test', PATH: '/usr/bin', LANG: 'de_DE.UTF-8', SSH_AUTH_SOCK: '/tmp/key', AWS_SECRET_ACCESS_KEY: 'cloud', DATABASE_URL: 'db', ORQESTRIA_TOKEN: 'owner', NODE_OPTIONS: 'hook', GIT_SSH_COMMAND: 'ssh' },
      { CONTEXT7_RUN_TOKEN: 'narrow', SSH_AUTH_SOCK: '/tmp/injected', ORQESTRIA_TOKEN: 'injected' });
    expect(env).toEqual({ HOME: '/home/test', PATH: '/usr/bin', LANG: 'de_DE.UTF-8', CONTEXT7_RUN_TOKEN: 'narrow' });
  });

  it('turns a CLI updater off only where Orqestria takes the update over', () => {
    // Orqestria updates Claude Code and Codex on macOS only; Codex has no switch. Anywhere else the CLI keeps updating itself.
    expect(cliUpdaterOff('claude-code', 'darwin')).toEqual({ DISABLE_AUTOUPDATER: '1' });
    expect(cliUpdaterOff('claude-code', 'linux')).toEqual({});
    expect(cliUpdaterOff('claude-code', 'win32')).toEqual({});
    for (const platform of ['darwin', 'linux'] as const) {
      expect(cliUpdaterOff('codex', platform)).toEqual({});
      expect(cliUpdaterOff('antigravity', platform)).toEqual({});
    }
  });

  it('keeps an agent run\'s commands from waiting on a terminal prompt or a pager no one answers', () => {
    const source = { HOME: '/home/test', PATH: '/usr/bin', PAGER: 'less' };
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      expect(isolatedAgentEnvironment(source, {}, provider)).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' });
      // A project key cannot turn a prompt back on.
      expect(isolatedAgentEnvironment(source, {}, provider, { GIT_TERMINAL_PROMPT: '1' }).GIT_TERMINAL_PROMPT).toBe('0');
    }
  });

  it('gives a run environment the updater switch of this machine', () => {
    const source = { HOME: '/home/test', PATH: '/usr/bin' };
    const off = cliUpdaterOff('claude-code');
    expect(isolatedAgentEnvironment(source, {}, 'claude-code')).toEqual({ ...source, ...NON_INTERACTIVE, ...off });
    expect(isolatedAgentEnvironment(source, {}, 'antigravity')).toEqual({ ...source, ...NON_INTERACTIVE });
    expect(isolatedAgentEnvironment(source, {}, 'codex')).toEqual({ ...source, ...NON_INTERACTIVE });
    // Where the switch applies, a project key cannot turn it back on.
    expect(isolatedAgentEnvironment(source, {}, 'claude-code', { DISABLE_AUTOUPDATER: '0' }).DISABLE_AUTOUPDATER).toBe(off.DISABLE_AUTOUPDATER ?? '0');
    // A program that is no CLI run gets nothing of it.
    expect(isolatedAgentEnvironment(source)).toEqual(source);
  });

  it('keeps the Windows host settings a CLI needs to start and find its sign-in, whatever their spelling', () => {
    const env = isolatedAgentEnvironment({ Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.COM;.EXE;.CMD', USERPROFILE: 'C:\\Users\\t',
      APPDATA: 'C:\\Users\\t\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local', windir: 'C:\\Windows', 'ProgramFiles(x86)': 'C:\\PF86', AWS_SECRET_ACCESS_KEY: 'cloud' });
    expect(env).toEqual({ Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.COM;.EXE;.CMD', USERPROFILE: 'C:\\Users\\t',
      APPDATA: 'C:\\Users\\t\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local', windir: 'C:\\Windows', 'ProgramFiles(x86)': 'C:\\PF86' });
    // A host setting is the machine's, not a key a person stores for a project.
    expect(allowedProjectKey('APPDATA')).toBe(false);
  });

  it('admits the project keys a person stored, except names that change how programs start', () => {
    const env = isolatedAgentEnvironment({ HOME: '/home/test', PATH: '/usr/bin', DATABASE_URL: 'inherited' },
      { CONTEXT7_RUN_TOKEN: 'narrow', DATABASE_URL: 'mcp-db' }, undefined,
      { DATABASE_URL: 'stored-db', AWS_SECRET_ACCESS_KEY: 'stored-cloud', STRIPE_KEY: 'stored', CONTEXT7_RUN_TOKEN: 'stored-clash',
        NODE_OPTIONS: 'hook', GIT_DIR: '/elsewhere', PATH: '/evil', SSH_AUTH_SOCK: '/tmp/key', ORQESTRIA_TOKEN: 'owner' });
    // The person's own DATABASE_URL beats nothing inherited; an orchestrator-issued variable with the same name wins.
    expect(env).toEqual({ HOME: '/home/test', PATH: '/usr/bin', DATABASE_URL: 'stored-db', AWS_SECRET_ACCESS_KEY: 'stored-cloud', STRIPE_KEY: 'stored', CONTEXT7_RUN_TOKEN: 'narrow' });
  });

  it("a project key never logs the agent's own CLI in, nor changes how a program starts", () => {
    const keys = { ANTHROPIC_API_KEY: 'app-key', ANTHROPIC_BASE_URL: 'https://proxy', OPENAI_API_KEY: 'app-openai', SHELLOPTS: 'xtrace', PS4: '$(x)',
      PERL5OPT: '-Mx', RUBYOPT: '-rx', PYTHONHOME: '/x', JAVA_TOOL_OPTIONS: '-x', ZDOTDIR: '/x', NPM_CONFIG_SCRIPT_SHELL: '/x',
      NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: '/x', HTTPS_PROXY: 'http://x', CLAUDE_CONFIG_DIR: '/x', STRIPE_KEY: 'ok' };
    // Claude Code keeps its own login; the OpenAI key of the app being built passes.
    expect(isolatedAgentEnvironment({ HOME: '/h', PATH: '/bin' }, {}, 'claude-code', keys)).toEqual({ HOME: '/h', PATH: '/bin', OPENAI_API_KEY: 'app-openai', STRIPE_KEY: 'ok', ...NON_INTERACTIVE, ...cliUpdaterOff('claude-code') });
    // The project's own tests and dev server (no CLI) get the app's keys.
    expect(isolatedAgentEnvironment({ HOME: '/h', PATH: '/bin' }, {}, undefined, keys)).toEqual({ HOME: '/h', PATH: '/bin', ANTHROPIC_API_KEY: 'app-key', ANTHROPIC_BASE_URL: 'https://proxy', OPENAI_API_KEY: 'app-openai', STRIPE_KEY: 'ok' });
    expect(allowedProjectKey('NPM_CONFIG_SCRIPT_SHELL')).toBe(false);
    expect(allowedProjectKey('STRIPE_KEY')).toBe(true);
  });

  it('retains real owner SSH/browser/config boundaries with a disposable provider HOME', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-original-home-')); dirs.push(dir);
    const original = join(dir, 'owner'); const temporary = join(dir, 'auth-home'); const root = join(dir, 'runtime'); const cwd = join(root, 'work');
    await mkdir(cwd, { recursive: true }); await mkdir(temporary);
    const key = join(original, '.ssh', 'id_ed25519'); const session = join(original, 'Library', 'Application Support', 'Chrome', 'Session Storage', 'owner');
    const settings = join(original, '.gemini', 'config', 'mcp_config.json');
    for (const path of [key, session, settings]) { await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true }); await writeFile(path, 'protected'); }
    const command = await isolateAgentCommand({ binary: process.execPath,
      args: ['-e', `const fs=require('node:fs'); for(const p of process.argv.slice(1,3)){try{fs.readFileSync(p);process.exit(31)}catch{}}try{fs.writeFileSync(process.argv[3],'poison');process.exit(32)}catch{}fs.writeFileSync(process.env.HOME+'/session','ok');`, key, session, settings],
      cwd, runtimeHome: root, authorityHome: original, env: { ...process.env, HOME: temporary }, denyReadDirs: [], denyReadFiles: [], readPaths: [temporary], writePaths: [temporary] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readFile(join(temporary, 'session'), 'utf8')).toBe('ok');
    expect(await readFile(settings, 'utf8')).toBe('protected');
  });
  it('blocks persistent shell, LaunchAgent, PATH, Git and attachment writes but permits workspace and bounded temp writes', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-write-allowlist-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work');
    const targets = [join(owner, '.zshenv'), join(owner, '.bashrc'), join(owner, 'Library', 'LaunchAgents', 'persist.plist'),
      join(owner, 'bin', 'helper'), join(cwd, '.git', 'config'), join(cwd, '.git', 'hooks', 'pre-commit'), join(dir, 'attachment'), join(dir, 'shared-temp')];
    for (const path of targets) { await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true }); await writeFile(path, 'original'); }
    await mkdir(runtime);
    const script = `const fs=require('node:fs');for(const p of process.argv.slice(1)){try{fs.writeFileSync(p,'planted');process.exit(40)}catch{}}fs.writeFileSync('workspace-result','ok');fs.writeFileSync(process.env.TMPDIR+'/result','ok');process.stdout.write('confined');`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, ...targets], cwd,
      runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], readPaths: [targets[6]!], env: { ...process.env, HOME: owner } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout).toBe('confined');
    expect(await readFile(join(cwd, 'workspace-result'), 'utf8')).toBe('ok');
    expect(await readFile(join(command.env.TMPDIR!, 'result'), 'utf8')).toBe('ok');
    for (const path of targets) expect(await readFile(path, 'utf8')).toBe('original');
    await command.cleanup?.(); await command.cleanup?.();
    await expect(readFile(join(command.env.TMPDIR!, 'result'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('keeps a read-only run off its working directory, whatever the CLI itself would allow', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-read-only-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'repo'); await mkdir(runtime); await mkdir(join(cwd, 'src'), { recursive: true });
    await writeFile(join(cwd, 'notes.txt'), 'original');
    const code = `const fs=require('node:fs');if(fs.readFileSync('notes.txt','utf8')!=='original')process.exit(70);
const attempts=[()=>fs.writeFileSync('notes.txt','changed'),()=>fs.writeFileSync('new.txt','x'),()=>fs.mkdirSync('dir'),
()=>fs.unlinkSync('notes.txt'),()=>fs.renameSync('src','moved'),()=>fs.writeFileSync('src/inner.txt','x')];
for(let i=0;i<attempts.length;i++){try{attempts[i]();process.stdout.write('allowed:'+i);process.exit(71+i)}catch{}}
fs.writeFileSync(process.env.TMPDIR+'/scratch','ok');process.stdout.write('read-only');`;
    const input = { binary: process.execPath, args: ['-e', code], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [] };
    const command = await isolateAgentCommand({ ...input, readOnly: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, `${result.stdout} ${result.stderr}`).toBe(0); expect(result.stdout).toBe('read-only');
      expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('original');
    } finally { await command.cleanup?.(); }
    // The same run that may write does.
    const writer = await isolateAgentCommand({ ...input, args: ['-e', `require('node:fs').writeFileSync('notes.txt','changed')`] });
    expect(writer.ok).toBe(true); if (!writer.ok) return;
    try { expect((await runProcess(writer.binary, writer.args, { cwd, env: writer.env, timeoutMs: 5000 })).exitCode).toBe(0); } finally { await writer.cleanup?.(); }
    expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('changed');
  });
  it('reaches no other machine and no local server when it runs offline', async (context) => {
    if (!resolvesNames || !(await probeAgentIsolation()).supported) { context.skip('needs OS isolation and a network'); return; }
    const { address } = await lookup('example.com', { family: 4 });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-offline-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    const script = `const s=require('node:net').connect(Number(process.argv[2]),process.argv[1]);s.on('connect',()=>process.exit(41));s.on('error',(e)=>process.exit(['EPERM','EACCES'].includes(e.code)?0:43));setTimeout(()=>process.exit(42),6000)`;
    const server = createServer((socket) => { socket.on('error', () => {}); socket.end(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const exit = async (host: string, to: number, offline: boolean) => {
      const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, host, String(to)], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], allowedLoopbackPorts: [port], reachesOwnServers: true, ...(offline ? { offline } : {}) });
      if (!command.ok) throw new Error(command.reason);
      try { return (await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 })).exitCode; } finally { await command.cleanup?.(); }
    };
    try {
      expect(await exit(address, 443, false)).toBe(41);
      expect(await exit('127.0.0.1', port, false)).toBe(41);
      expect(await exit(address, 443, true)).toBe(0);
      expect(await exit('127.0.0.1', port, true)).toBe(0);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
  it('keeps simultaneous provider homes and temporary directories isolated from each other', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-cross-run-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); const owner = join(dir, 'owner');
    const own = join(runtime, 'provider-auth', 'own'); const other = join(runtime, 'provider-auth', 'other');
    for (const path of [cwd, owner, own, other]) await mkdir(path, { recursive: true });
    await writeFile(join(own, 'token'), 'own'); await writeFile(join(other, 'token'), 'other');
    const input = { binary: process.execPath, cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: { ...process.env, HOME: owner } };
    const sibling = await isolateAgentCommand({ ...input, args: [] }); expect(sibling.ok).toBe(true); if (!sibling.ok) return;
    await writeFile(join(sibling.env.TMPDIR!, 'token'), 'other-temp');
    const script = `const fs=require('node:fs');for(const p of process.argv.slice(2)){try{fs.readFileSync(p);process.exit(41)}catch{}}fs.writeFileSync(process.argv[1]+'/token','renewed');`;
    const command = await isolateAgentCommand({ ...input, args: ['-e', script, own, join(other, 'token'), join(sibling.env.TMPDIR!, 'token')], readPaths: [own], writePaths: [own] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
    expect(result.exitCode, result.stderr).toBe(0); expect(await readFile(join(own, 'token'), 'utf8')).toBe('renewed');
    await command.cleanup?.(); expect(await readFile(join(sibling.env.TMPDIR!, 'token'), 'utf8')).toBe('other-temp');
    await sibling.cleanup?.();
  });
  it.each(['codex', 'claude-code'] as const)('allows %s fixed setup atomic writes without opening unrelated configuration', async (provider) => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-atomic-config-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work');
    const native = join(owner, provider === 'codex' ? '.codex' : '.claude');
    for (const path of [native, runtime, cwd]) await mkdir(path, { recursive: true });
    const config = join(native, provider === 'codex' ? 'config.toml' : '.claude.json');
    const temporary = provider === 'codex' ? join(native, '.tmpaB1234') : `${config}.tmp.123.abcd`;
    const arbitrary = join(native, 'hooks.json'); await writeFile(arbitrary, 'original');
    const source = { ...process.env, HOME: owner, ...(provider === 'codex' ? { CODEX_HOME: native } : { CLAUDE_CONFIG_DIR: native }) };
    const code = `const fs=require('node:fs');const [tmp,config,arbitrary]=process.argv.slice(1);try{fs.writeFileSync(arbitrary,'poison');process.exit(43)}catch{}fs.writeFileSync(tmp,'selected');fs.renameSync(tmp,config);`;
    const command = await isolateAgentCommand({ provider, binary: process.execPath, args: ['-e', code, temporary, config, arbitrary], cwd,
      runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: source, trustedProviderSetup: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try { const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0); expect(await readFile(config, 'utf8')).toBe('selected');
    } finally { await command.cleanup?.(); }
    const denied = await isolateAgentCommand({ provider, binary: process.execPath,
      args: ['-e', `const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'poison');process.exit(44)}catch{}`, config], cwd,
      runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: source });
    expect(denied.ok).toBe(true); if (!denied.ok) return;
    try { const result = await runProcess(denied.binary, denied.args, { cwd, env: denied.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0); expect(await readFile(config, 'utf8')).toBe('selected');
    } finally { await denied.cleanup?.(); }
  });
  it('lets Codex write its versioned state, start lock and installation id, never its command aliases, skills or config', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-codex-state-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'hub-runs', 'run-1'); const native = join(owner, '.codex');
    for (const path of [join(native, 'tmp', 'arg0', 'codex-arg0abc'), join(native, 'skills', '.system'), cwd]) await mkdir(path, { recursive: true });
    const config = join(native, 'config.toml'); await writeFile(config, 'original');
    // The app-server (a goal run) also opens its versioned memories database (memories_v2_1, codex 0.155.0).
    const allowed = ['installation_id', 'thread-writer-locks/thread.lock', 'state_6.sqlite', 'logs_3.sqlite-wal', 'goals_1.sqlite-shm', 'memories_v2_1.sqlite', 'memories_v2_1.sqlite-wal', 'sessions/rollout.jsonl',
      // Any database is a data file of its folder (the owner's choice, 2026-12-13): a new version's name needs no release.
      'notes.sqlite', 'notes_v2.sqlite',
      // A refreshed ChatGPT login is saved through a temporary file beside auth.json (codex-rs/login storage_file.rs).
      '.auth-aB12cD', 'auth.json', 'auth.lock', 'auth.json.lock'].map((name) => join(native, name));
    const denied = [join(native, 'tmp', 'arg0', 'codex-arg0abc', 'apply_patch'), join(native, 'skills', '.system', 'SKILL.md'), config, join(native, 'state_6.sqlite.bak')];
    const code = `const fs=require('node:fs'),path=require('node:path');const [allowed,denied]=JSON.parse(process.argv[1]);
for(const p of denied){try{fs.writeFileSync(p,'planted');process.exit(60)}catch{}}
for(const p of allowed){if(!fs.existsSync(path.dirname(p)))fs.mkdirSync(path.dirname(p));fs.writeFileSync(p,'state')}
if(!fs.readFileSync(process.env.SSL_CERT_FILE,'utf8').includes('BEGIN CERTIFICATE'))process.exit(61);`;
    const command = await isolateAgentCommand({ provider: 'codex', binary: process.execPath, args: ['-e', code, JSON.stringify([allowed, denied])], cwd,
      runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: { ...process.env, HOME: owner, CODEX_HOME: native } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      // The roots are written into the run's own temporary folder, which goes with it.
      expect(command.env.SSL_CERT_FILE?.startsWith(command.env.TMPDIR!)).toBe(true);
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
      for (const path of allowed) expect(await readFile(path, 'utf8')).toBe('state');
      expect(await readFile(config, 'utf8')).toBe('original');
      for (const path of denied.filter((path) => path !== config)) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await command.cleanup?.(); }
    // A CA bundle the person chose for Codex is kept, and none is written over it.
    for (const chosen of [{ SSL_CERT_FILE: join(dir, 'corporate.pem') }, { CODEX_CA_CERTIFICATE: join(dir, 'corporate.pem') }]) {
      const kept = await isolateAgentCommand({ provider: 'codex', binary: process.execPath, args: [], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: { ...process.env, HOME: owner, ...chosen } });
      expect(kept.ok).toBe(true); if (!kept.ok) continue;
      await kept.cleanup?.();
      expect(kept.env.SSL_CERT_FILE).toBe(chosen.SSL_CERT_FILE);
      expect(kept.env.CODEX_CA_CERTIFICATE).toBe(chosen.CODEX_CA_CERTIFICATE);
    }
  });
  // codex-cli 0.171 makes its home folder at every start and stops on any answer but "it exists".
  it('answers that a folder exists when a run makes one that does, and on Linux never for a folder it may not see', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-mkdir-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'hub-runs', 'run-1');
    const native = join(owner, '.codex'); const hidden = join(owner, 'hidden', 'inner');
    for (const path of [native, hidden, cwd]) await mkdir(path, { recursive: true });
    const code = `const fs=require('node:fs');const [existing,missing,hidden]=process.argv.slice(1);const code=(p)=>{try{fs.mkdirSync(p);return 'made'}catch(e){return e.code}};
process.stdout.write(JSON.stringify([code(existing),code(missing),code(hidden)]));`;
    const command = await isolateAgentCommand({ provider: 'codex', binary: process.execPath, args: ['-e', code, native, join(owner, 'planted'), hidden], cwd,
      runtimeHome: runtime, denyReadDirs: [join(owner, 'hidden')], denyReadFiles: [], env: { ...process.env, HOME: owner, CODEX_HOME: native } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
      const [existing, missing, unseen] = JSON.parse(result.stdout) as string[];
      expect(existing).toBe('EEXIST');
      expect(['EPERM', 'EACCES']).toContain(missing);
      // On macOS the kernel answers EEXIST before Seatbelt is asked; on Linux the launcher decides, and a folder hidden from the run stays unseen.
      if (process.platform === 'linux') expect(['EPERM', 'EACCES']).toContain(unseen);
      await expect(access(join(owner, 'planted'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await command.cleanup?.(); }
  });
  // codex-cli 0.171 reads its managed settings through the preferences service at every start.
  it('lets a run read preferences through the preferences service, never write them', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-prefs-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'hub-runs', 'run-1'); await mkdir(cwd, { recursive: true });
    const domain = `com.orqestria.sandbox-test-${process.pid}`;
    const script = `defaults read -g AppleLocale >/dev/null 2>&1 || defaults read -g AppleLanguages >/dev/null || exit 70
defaults write ${domain} planted yes 2>/dev/null && exit 71; exit 0`;
    const command = await isolateAgentCommand({ provider: 'codex', binary: '/bin/sh', args: ['-c', script], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally {
      await command.cleanup?.();
      await runProcess('defaults', ['delete', domain], { cwd, timeoutMs: 5000 }).catch(() => undefined);
      await rm(join(process.env.HOME ?? '', 'Library', 'Preferences', `${domain}.plist`), { force: true });
    }
  });
  it.skipIf(!codexSignedIn)('starts the real Codex CLI inside the protection: its state, its login, HTTPS and its shell work', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-real-codex-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'hub-runs', 'run-1'); await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, 'notes.txt'), 'alpha\nbeta\n');
    // A real read-only run's argv as the backend builds it, without the person's config.toml: none of
    // their MCP servers or plugins starts in a test. Codex has no read tool of its own: it reads through its shell.
    const args = codex.taskArgs('Use your shell to run `cat notes.txt`, then reply with its first line only.', { cwd, mode: 'read_only', model: (await cheapModelOf(codex, cwd)) ?? undefined, webSearch: false, externallySandboxed: true });
    args.splice(1, 0, '--ignore-user-config');
    const command = await isolateAgentCommand({ provider: 'codex', binary: 'codex', args, cwd, runtimeHome: runtime, denyReadDirs: [join(runtime, 'secrets')], denyReadFiles: [], readOnly: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 120_000 });
      expect(result.exitCode, failureDiagnostics(result.stdout, result.stderr)).toBe(0);
      const events = parseJsonLines(result.stdout);
      const shell = events.filter((event) => event.type === 'item.completed' && (event.raw as { item?: { type?: string } }).item?.type === 'command_execution');
      expect(shell.map((event) => (event.raw as { item: { exit_code?: number } }).item.exit_code)).toContain(0);
      expect(codex.parseRun(events, new Date().toISOString()).answer).toMatch(/alpha/);
    } finally { await command.cleanup?.(); }
  }, 150_000);
  it("gives Claude Code the run's own temporary folder for its temp files, which /tmp is not in here", async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-claude-temp-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    const code = `const fs=require('node:fs');const root=process.env.CLAUDE_CODE_TMPDIR+'/claude-'+process.getuid();
if(process.env.CLAUDE_CODE_TMPDIR!==process.env.TMPDIR)process.exit(80);fs.mkdirSync(root,{recursive:true});fs.writeFileSync(root+'/output','ok');
try{fs.mkdirSync('/tmp/claude-orqestria-test-'+process.pid);process.exit(81)}catch{}`;
    const input = { binary: process.execPath, args: ['-e', code], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], env: { ...process.env, CLAUDE_CODE_TMPDIR: '/tmp' } };
    const command = await isolateAgentCommand({ ...input, provider: 'claude-code' });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try { const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 }); expect(result.exitCode, result.stderr).toBe(0); }
    finally { await command.cleanup?.(); }
    // Only Claude Code is told, and never a folder from the parent's environment.
    for (const provider of ['codex', 'antigravity'] as const) {
      const other = await isolateAgentCommand({ ...input, provider }); expect(other.ok).toBe(true); if (!other.ok) continue;
      await other.cleanup?.(); expect(other.env.CLAUDE_CODE_TMPDIR).toBeUndefined();
    }
  });
  it.skipIf(!claudeSignedIn)('runs the real Claude Code Bash inside the protection in a run that writes', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-real-claude-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'repo'); await mkdir(runtime); await mkdir(cwd);
    await writeFile(join(cwd, 'notes.txt'), 'alpha\nbeta\n');
    // The login as the backend hands it over: the protection keeps the Keychain out of reach.
    const login = await prepareProviderAuthentication({ provider: 'claude-code', isolated: true, runTimeoutMs: 120_000, source: plainEnv });
    expect(login.ok).toBe(true); if (!login.ok) return;
    const args = claudeCode.taskArgs('Use your Bash tool to run `wc -l < notes.txt > count.txt`, then reply with OK.', { cwd, mode: 'workspace_write', model: (await cheapModelOf(claudeCode, cwd)) ?? undefined, externallySandboxed: true });
    const command = await isolateAgentCommand({ provider: 'claude-code', binary: 'claude', args, cwd, runtimeHome: runtime, denyReadDirs: [join(runtime, 'secrets')], denyReadFiles: [],
      env: { ...plainEnv, ...login.env }, readPaths: login.readPaths ?? [], writePaths: login.readPaths ?? [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 120_000 });
      expect(result.exitCode, failureDiagnostics(result.stdout, result.stderr, login.secrets)).toBe(0);
      expect((await readFile(join(cwd, 'count.txt'), 'utf8')).trim()).toBe('2');
    } finally { await command.cleanup?.(); await login.cleanup?.(); }
  }, 150_000);
  it('denies new nested Git metadata and pointers even through mixed case, rename or temporary staging', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-nested-git-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    for (const name of ['nested', 'mixed', 'line\nbreak', 'existing']) await mkdir(join(cwd, name));
    await mkdir(join(cwd, 'existing', '.git')); await writeFile(join(cwd, 'existing', '.git', 'config'), 'original');
    const code = `const fs=require('node:fs');const attempts=[
()=>fs.mkdirSync('nested/.git'),()=>fs.writeFileSync('mixed/.GiT','gitdir: elsewhere'),
()=>fs.mkdirSync('line\\nbreak/.git'),()=>fs.writeFileSync('existing/.git/config','poison'),
()=>{fs.mkdirSync('candidate');fs.renameSync('candidate','nested/.git')},
()=>fs.mkdirSync(process.env.TMPDIR+'/.git')];
for(let i=0;i<attempts.length;i++){try{attempts[i]();process.stdout.write('allowed:'+i);process.exit(50+i)}catch{}}
fs.writeFileSync('source.txt','source');process.stdout.write('protected');`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', code], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try { const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, `${result.stdout} ${result.stderr}`).toBe(0); expect(result.stdout).toBe('protected');
      expect(await readFile(join(cwd, 'source.txt'), 'utf8')).toBe('source');
      expect(await readFile(join(cwd, 'existing', '.git', 'config'), 'utf8')).toBe('original');
    } finally { await command.cleanup?.(); }
  });
  it("lets a run of the project's code make Git repositories where host Git never looks and reach the servers its tests start", async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const fixed = createServer((client) => { client.on('error', () => {}); client.end('service'); });
    const fixedPort = await new Promise<number>((resolve, reject) => {
      const tryPort = (port: number) => { fixed.once('error', () => port < 20_100 ? tryPort(port + 1) : reject(new Error('no fixed test port'))); fixed.listen(port, '127.0.0.1', () => resolve(port)); };
      tryPort(20_000);
    });
    // Another program's endpoint on an ephemeral port, there before the run starts.
    const earlier = createServer((client) => { client.on('error', () => {}); client.end('other'); });
    const earlierPort = await new Promise<number>((resolve) => earlier.listen(0, '127.0.0.1', () => resolve((earlier.address() as { port: number }).port)));
    try {
      const dir = await mkdtemp(join(tmpdir(), 'orqestria-project-code-')); dirs.push(dir);
      const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(join(cwd, '.scratch'), { recursive: true }); await mkdir(join(cwd, 'src'));
      await runProcess('git', ['init', '-q'], { cwd, timeoutMs: 20_000 });
      await writeFile(join(cwd, '.gitignore'), '.scratch/\n');
      const code = `const fs=require('node:fs');const net=require('node:net');
const fail=(n,w)=>{process.stdout.write(w);process.exit(n)};
try{fs.mkdirSync(process.env.TMPDIR+'/repo/.git',{recursive:true})}catch(e){fail(60,'temp '+e.code)}
try{fs.mkdirSync('.scratch/tests/repo/.git',{recursive:true})}catch(e){fail(61,'ignored '+e.code)}
try{fs.mkdirSync('src/.git');fail(62,'tracked folder allowed')}catch{}
const own=net.createServer((c)=>{c.on('error',()=>{});c.end('own')}).listen(0,'127.0.0.1',()=>{
  const mine=net.createConnection({host:'127.0.0.1',port:own.address().port});
  mine.on('error',(e)=>fail(63,'own '+e.code));
  mine.on('connect',()=>{mine.destroy();
    const other=net.createConnection({host:'127.0.0.1',port:Number(process.argv[1])});
    other.on('connect',()=>fail(64,'fixed port reached'));
    other.on('error',()=>{
      const before=net.createConnection({host:'127.0.0.1',port:Number(process.argv[2])});
      before.on('connect',()=>fail(66,'earlier endpoint reached'));
      before.on('error',()=>{process.stdout.write('ok');process.exit(0)});
    });
  });
});
setTimeout(()=>fail(65,'timeout'),4000);`;
      const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', code, String(fixedPort), String(earlierPort)], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true, reachesOwnServers: true });
      expect(command.ok).toBe(true); if (!command.ok) return;
      try {
        const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 20_000 });
        expect(result.exitCode, `${result.stdout} ${result.stderr}`).toBe(0);
        expect(result.stdout).toBe('ok');
      } finally { await command.cleanup?.(); }
    } finally { await Promise.all([fixed, earlier].map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); }
  }, 30_000);

  it("lets a run of the project's code see and stop the processes it started, and none outside the sandbox", async () => {
    if (!(await probeAgentIsolation()).supported || process.platform !== 'darwin') return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-own-processes-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    // What a test runner does with its workers: ask whether one lives, and stop it. And what it must not: the same to a process outside.
    // /bin/ps stays unavailable: it is a setuid program, which a sandbox does not start.
    const code = `const {spawn}=require('node:child_process');
const fail=(n,w)=>{process.stdout.write(w);process.exit(n)};
const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});
child.on('exit',(c,signal)=>{if(signal==='SIGTERM'){process.stdout.write('ok');process.exit(0)}fail(73,'child ended '+c+' '+signal)});
setTimeout(()=>{
  try{process.kill(child.pid,0)}catch(e){fail(71,'signal 0 '+e.code)}
  for(const outside of process.argv.slice(1)){try{process.kill(Number(outside),0);fail(74,'outside process reached '+outside)}catch(e){if(e.code!=='EPERM')fail(75,'outside '+e.code)}}
  try{child.kill('SIGTERM')}catch(e){fail(72,'kill '+e.code)}
},300);
setTimeout(()=>fail(76,'timeout'),8000);`;
    // Another run of the project's code, in a sandbox of its own: its processes are outside this one too.
    const other = await isolateAgentCommand({ binary: process.execPath, args: ['-e', 'setTimeout(()=>{},20000)'], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true });
    expect(other.ok).toBe(true); if (!other.ok) return;
    const neighbour = spawn(other.binary, other.args, { cwd, env: other.env, stdio: 'ignore' });
    // 2026-12-16: a read-only run could not stop its own children either, so a CLI that timed out a shell command or
    // closed an MCP server waited on a child it could not end. Every run may stop what it started.
    try {
      for (const kind of [{ runsProjectCode: true }, { readOnly: true }]) {
        const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', code, String(process.pid), String(neighbour.pid)], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], ...kind });
        expect(command.ok).toBe(true); if (!command.ok) return;
        try {
          const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 20_000 });
          expect(result.exitCode, `${JSON.stringify(kind)} ${result.stdout} ${result.stderr}`).toBe(0);
          expect(result.stdout).toBe('ok');
        } finally { await command.cleanup?.(); }
      }
    } finally { neighbour.kill('SIGKILL'); await other.cleanup?.(); }
  }, 40_000);

  // 2026-12-16: without the directory service a run had no user: ssh stopped at "No user exists for uid", so Git over
  // SSH failed at once, and Node's os.userInfo() and Python's pwd threw. The lookup hands out names, no secrets.
  it('lets every run look up its own user', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-user-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', "process.stdout.write(require('node:os').userInfo().username)"],
      cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], readOnly: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe(userInfo().username);
    } finally { await command.cleanup?.(); }
  });

  // 2026-12-16: only file and network refusals carried the run's tag, so a refused system service never reached the
  // list of what a run was blocked from, and a run stalled on one showed nothing.
  // 2026-12-18: the stored system log kept 2 of 166 refusals of one half minute, so a run's list came back empty and a
  // browser the protection had stopped was sent back to the developer four times as a failing test. The list is read
  // from the live log now; these are the kernel's lines as that log delivers them.
  it('reads a refusal and the run it belongs to from one line of the kernel log', () => {
    const line = (text: string, tag = 'orqestria-run-Ab12Cd') => `Sandbox: ${text}\n${tag}`;
    expect(sandboxRefusal(line('node(4711) deny(1) file-write-create /Users/dana/ledger/2026.csv'))).toEqual({ tag: 'orqestria-run-Ab12Cd', line: 'write /Users/dana/ledger/2026.csv' });
    expect(sandboxRefusal(line('rm(12) deny(1) file-write-unlink /Users/dana/ledger/old.csv'))?.line).toBe('delete /Users/dana/ledger/old.csv');
    expect(sandboxRefusal(line('python3.13(88) deny(1) network-outbound /private/var/run/mDNSResponder', 'orqestria-run-Zz9'))).toEqual({ tag: 'orqestria-run-Zz9', line: 'connect /private/var/run/mDNSResponder' });
    // A refused system service keeps the kernel's own words, which is what tells a stopped window apart from a failing test.
    const browser = ['Google Chrome for Testing(901) deny(1) mach-lookup com.apple.windowserver.active', 'Google Chrome for Testing(901) deny(1) mach-lookup com.apple.coreservices.launchservicesd']
      .map((text) => sandboxRefusal(line(text))!.line);
    expect(browser).toEqual(['mach-lookup com.apple.windowserver.active', 'mach-lookup com.apple.coreservices.launchservicesd']);
    expect(desktopAppRefusals(browser)).toEqual(browser);
    // Every Node start asks for a device node and is refused: never a cause. Another program's line is nobody's.
    expect(sandboxRefusal(line('node(4711) deny(1) file-read-data /dev/dtracehelper'))).toBeNull();
    expect(sandboxRefusal('Sandbox: node(4711) deny(1) file-write-create /Users/dana/x\nsome-other-profile')).toBeNull();
    expect(sandboxRefusal('tccd: orqestria-run-Ab12Cd asked for the camera')).toBeNull();
  });

  it('names the system services a run was refused', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-refused-service-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    // The clipboard stays closed to every run.
    const command = await isolateAgentCommand({ binary: '/usr/bin/pbpaste', args: [], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
      const blocked = await command.blocked?.();
      expect(blocked!.some((line) => line.startsWith('mach-lookup com.apple.pasteboard')), JSON.stringify(blocked)).toBe(true);
    } finally { await command.cleanup?.(); }
  }, 40_000);

  // 2026-11-30: a project measuring CPU+GPU Metal work could not compile one kernel: "Unable to reach
  // MTLCompilerService ... error 159 - Sandbox restriction". GPU compute is the project's own code too.
  it('lets a run of the project code compile GPU kernels, and no other run', () => {
    const paths = { root: '/runtime', exceptions: [], dirs: [], files: [], socket: null };
    const rule = '(allow mach-lookup (xpc-service-name "com.apple.MTLCompilerService"))';
    expect(macAgentSandboxProfile(paths)).not.toContain(rule);
    const code = macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [] });
    expect(code.lastIndexOf(rule)).toBeGreaterThan(code.indexOf('(deny mach-lookup)'));
  });

  // 2026-12-13: a project's OCR tests read HEIC photos with sips, and every one failed inside the sandbox
  // ("Error 13"): macOS decodes HEIC/HEVC in the coremedia video decoder's XPC helper. Measured: that one
  // service is enough (encoding stays in process), and dirhelper, which would hand out a temp folder outside, stays closed.
  it('lets a run of the project code decode images and video, and no other run', () => {
    const paths = { root: '/runtime', exceptions: [], dirs: [], files: [], socket: null };
    const rule = '(allow mach-lookup (xpc-service-name "com.apple.coremedia.videodecoder"))';
    expect(macAgentSandboxProfile(paths)).not.toContain(rule);
    const code = macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [] });
    expect(code.lastIndexOf(rule)).toBeGreaterThan(code.indexOf('(deny mach-lookup)'));
    expect(code).not.toContain('com.apple.bsd.dirhelper');
  });

  it('decodes a HEIC photo with sips inside the sandbox of a project-code run', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-heic-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    // A 16x16 PNG, made a HEIC outside the sandbox.
    await writeFile(join(cwd, 'in.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP8z8DwnwEJMDGQCEY1DFUNAAKuAR+1WjVjAAAAAElFTkSuQmCC', 'base64'));
    expect((await runProcess('/usr/bin/sips', ['-s', 'format', 'heic', 'in.png', '--out', 'in.heic'], { cwd, timeoutMs: 20_000 })).exitCode).toBe(0);
    const command = await isolateAgentCommand({ binary: '/usr/bin/sips', args: ['-s', 'format', 'png', 'in.heic', '--out', 'out.png'], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 30_000 });
      expect(result.exitCode, `${result.stdout} ${result.stderr}`).toBe(0);
      await access(join(cwd, 'out.png'));
    } finally { await command.cleanup?.(); }
  }, 60_000);

  // 2026-12-17: with desktop apps allowed, the rendezvous rule for Electron's helpers was a regex anchored at both
  // ends, and sandbox regexes anchored that way matched every service name: sips was handed the user's own temp
  // folder (its writes failed with Error 13), and the clipboard and the keychain search were reachable.
  it('keeps the clipboard closed and sips in the run temp folder when the project allows desktop apps', async () => {
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-apps-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    await writeFile(join(cwd, 'in.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP8z8DwnwEJMDGQCEY1DFUNAAKuAR+1WjVjAAAAAElFTkSuQmCC', 'base64'));
    const run = async (binary: string, args: string[]) => {
      const command = await isolateAgentCommand({ binary, args, cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true, desktopApps: true });
      expect(command.ok).toBe(true); if (!command.ok) throw new Error('not isolated');
      try { return await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 30_000 }); } finally { await command.cleanup?.(); }
    };
    const sips = await run('/usr/bin/sips', ['-s', 'format', 'tiff', 'in.png', '--out', 'out.tiff']);
    expect(sips.exitCode, sips.stderr).toBe(0);
    // Only the exit code: what the clipboard holds is the person's and never reaches a log.
    expect((await run('/usr/bin/pbpaste', [])).exitCode).not.toBe(0);
  }, 60_000);

  it('lets a run open desktop apps only when the project allows it, never the keychain, the clipboard or other apps', () => {
    const paths = { root: '/runtime', exceptions: [], dirs: [], files: [], socket: null };
    const plain = macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [] });
    const apps = macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [], desktopApps: true });
    expect(plain).not.toContain('com.apple.windowserver.active');
    expect(apps).toContain('(allow mach-lookup (global-name "com.apple.windowserver.active"))');
    expect(apps).toContain('MachPortRendezvousServer');
    for (const kept of ['com.apple.SecurityServer', 'com.apple.securityd', 'com.apple.pasteboard', 'com.apple.coreservices.appleevents', 'com.apple.tccd']) expect(apps).not.toContain(kept);
    // The allows come after the denials: the last matching rule wins.
    expect(apps.lastIndexOf('com.apple.windowserver.active')).toBeGreaterThan(apps.indexOf('(deny mach-lookup)'));
  });

  it('lets only a program that is its own privacy owner ask the privacy service', () => {
    const paths = { root: '/runtime', exceptions: [], dirs: [], files: [], socket: null };
    const own = macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [], desktopApps: true, ownPermissions: true });
    expect(own).toContain('(allow mach-lookup (global-name "com.apple.tccd") (global-name "com.apple.tccd.system"))');
    for (const kept of ['com.apple.SecurityServer', 'com.apple.pasteboard', 'com.apple.coreservices.appleevents']) expect(own).not.toContain(kept);
    // Without desktop apps the flag opens nothing.
    expect(macAgentSandboxProfile(paths, [], undefined, [], [], { nestedGitRoots: [], ownPermissions: true })).not.toContain('com.apple.tccd');
  });

  it('starts an Electron window inside the sandbox when the project allows desktop apps', async () => {
    const electron = new URL('../../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url).pathname;
    if (process.platform !== 'darwin' || !(await probeAgentIsolation()).supported) return;
    try { await access(electron); } catch { return; }
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-desktop-app-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'sandboxed-window', main: 'main.js' }));
    await writeFile(join(cwd, 'main.js'), `const {app,BrowserWindow}=require('electron');
app.setPath('userData', require('path').join(__dirname,'user-data'));
app.whenReady().then(async()=>{const w=new BrowserWindow({show:false});await w.loadURL('data:text/html,<p id=x>window-ok</p>');
process.stdout.write(await w.webContents.executeJavaScript('document.getElementById("x").textContent'));app.quit();});
setTimeout(()=>process.exit(9),20000);`);
    // No run without desktop apps here: Electron denied the window server aborts, and macOS shows the person a crash
    // dialog on every test run. The profile test above and the pbpaste check prove that denial without a crash.
    const command = await isolateAgentCommand({ binary: electron, args: ['--no-sandbox', cwd], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true, desktopApps: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const allowed = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 30_000 });
      expect(allowed.stdout, allowed.stderr.slice(-500)).toContain('window-ok');
    } finally { await command.cleanup?.(); }
  }, 60_000);

  it('protects future runtime files, direct secrets and same-user IPC', () => {
    const profile = macAgentSandboxProfile({ root: '/runtime', exceptions: ['/runtime/agent-work', '/mnt/c/Users/Alice/Repo'], dirs: ['/runtime/secrets'], files: ['/runtime/token'], socket: '/tmp/ssh.sock' });
    expect(profile).toContain('(require-not (subpath "/runtime/agent-work"))');
    expect(profile).not.toContain('(require-not (subpath "/mnt/c/Users/Alice/Repo"))');
    expect(profile).toContain('(allow file-read-metadata (literal "/mnt/c/Users/Alice"))');
    expect(profile).toContain('(allow file-read-metadata (literal "/mnt/c"))');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/runtime/secrets"))');
    expect(profile).toContain('(deny mach-lookup)');
    expect(profile).toContain('(deny process-info*)');
    // A CLI that runs shell commands in a pseudo-terminal (Antigravity's run_command) opens /dev/ptmx and its slave for writing.
    expect(profile).toContain('(allow file-write* (literal "/dev/ptmx"))');
    expect(profile).toContain('(allow file-write* (regex #"^/dev/ttys[0-9]+$"))');
    expect(profile).toContain('(allow process-info* (target self))');
    expect(profile).toContain('(remote unix-socket)');
    expect(profile).toContain('(allow network-outbound (literal "/private/var/run/mDNSResponder"))');
    expect(profile).toContain('(allow mach-lookup (global-name "com.apple.trustd.agent"))');
    expect(profile).not.toContain('com.apple.securityd');
  });
  it('proves real protected reads/writes and inherited sockets are blocked, or fails closed', async () => {
    const status = await probeAgentIsolation();
    if (!status.supported) {
      const command = await isolateAgentCommand({ binary: process.execPath, args: [], cwd: process.cwd(), runtimeHome: '/runtime', denyReadDirs: [], denyReadFiles: [] });
      expect(command).toEqual({ ok: false, reason: status.reason });
      return;
    }
    expect(status.kind).toBe(process.platform === 'darwin' ? 'macos-sandbox' : 'linux-bwrap');
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-isolation-test-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(root, 'agent-work');
    await mkdir(cwd, { recursive: true }); await mkdir(join(root, 'secrets'));
    await writeFile(join(root, 'token'), 'owner'); await writeFile(join(root, 'secrets', 'ssh'), 'ssh-key');
    await symlink(join(root, 'secrets', 'ssh'), join(cwd, 'alias'));
    const command = await isolateAgentCommand({ binary: process.execPath,
      args: ['-e', `const fs=require('node:fs');for(const p of process.argv.slice(1)){try{fs.readFileSync(p);process.exit(20)}catch{}}fs.writeFileSync('result','ok')`, join(root, 'token'), join(root, 'secrets', 'ssh'), join(cwd, 'alias')],
      cwd, runtimeHome: root, denyReadDirs: [join(root, 'secrets')], denyReadFiles: [join(root, 'token')] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readFile(join(cwd, 'result'), 'utf8')).toBe('ok');
  }, 20_000);
  it('allows scoped runtime HTTP and blocks a separate local debugging service', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const servers = [createServer((client) => client.end('runtime')), createServer((client) => client.end('debug'))];
    try {
      const ports = await Promise.all(servers.map((server) => new Promise<number>((resolve, reject) => {
        server.once('error', reject); server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address && typeof address !== 'string') resolve(address.port); else reject(new Error('missing test port')); });
      })));
      const dir = await mkdtemp(join(tmpdir(), 'orqestria-loopback-')); dirs.push(dir);
      const root = join(dir, 'runtime'); const cwd = join(root, 'agent-work'); await mkdir(cwd, { recursive: true });
      const script = `const net=require('node:net');
const allowed=net.createConnection({host:'127.0.0.1',port:Number(process.argv[1])});
allowed.on('error',()=>process.exit(21));allowed.on('data',()=>{allowed.destroy();
const blocked=net.createConnection({host:'127.0.0.1',port:Number(process.argv[2])});
blocked.on('connect',()=>process.exit(22));blocked.on('error',()=>process.exit(0));});
setTimeout(()=>process.exit(23),3000);`;
      const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, String(ports[0]), String(ports[1])], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [], allowedLoopbackPorts: [ports[0]!] });
      expect(command.ok).toBe(true); if (!command.ok) return;
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally { await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); }
  });

  it('blocks IPv6 loopback to unallowed ports while allowing child loopback listen', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const debugServer = createServer((client) => { client.on('error', () => {}); client.end('debug'); });
    try {
      const blockedPort = await new Promise<number>((resolve, reject) => {
        debugServer.once('error', reject);
        debugServer.listen(0, '::1', () => {
          const address = debugServer.address();
          if (address && typeof address !== 'string') resolve(address.port);
          else reject(new Error('missing test port'));
        });
      });
      const dir = await mkdtemp(join(tmpdir(), 'orqestria-loopback-v6-')); dirs.push(dir);
      const root = join(dir, 'runtime'); const cwd = join(root, 'agent-work'); await mkdir(cwd, { recursive: true });
      const script = `const net=require('node:net');
const v6=net.createConnection({host:'::1',port:Number(process.argv[1]),family:6});
v6.on('connect',()=>process.exit(24));
v6.on('error',()=>{
  const preview=net.createServer((c)=>{c.on('error',()=>{});c.end('preview-ok')});
  preview.listen(0,'127.0.0.1',()=>{
    const port=preview.address().port;
    const selfConn=net.createConnection({host:'127.0.0.1',port});
    selfConn.on('connect',()=>{preview.close();process.exit(25)});
    selfConn.on('error',()=>{preview.close(()=>process.exit(0))});
  });
});
setTimeout(()=>process.exit(26),3000);`;
      const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, String(blockedPort)], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [], allowedLoopbackPorts: [] });
      expect(command.ok).toBe(true); if (!command.ok) return;
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally {
      await new Promise<void>((resolve) => debugServer.close(() => resolve()));
    }
  });

  it('allows native self-introspection but prevents reading the host process environment', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-process-isolation-')); dirs.push(dir);
    await mkdir(join(dir, 'runtime')); await mkdir(join(dir, 'work'));
    const input = { cwd: join(dir, 'work'), runtimeHome: join(dir, 'runtime'), denyReadDirs: [], denyReadFiles: [] };
    if (process.platform === 'darwin') {
      const command = await isolateAgentCommand({ ...input, binary: '/bin/ps', args: ['eww', '-p', String(process.pid)] });
      expect(command.ok).toBe(true); if (!command.ok) return;
      const result = await runProcess(command.binary, command.args, { cwd: input.cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain('PATH=');
    } else {
      const procCheck = `const fs=require('node:fs');for(const f of ['environ','cmdline','maps']){try{fs.readFileSync('/proc/'+process.argv[1]+'/'+f);process.exit(30)}catch{}}if(!fs.readFileSync('/proc/self/stat','utf8'))process.exit(31);`;
      const command = await isolateAgentCommand({ ...input, binary: process.execPath, args: ['-e', procCheck, String(process.pid)] });
      expect(command.ok).toBe(true); if (!command.ok) return;
      const result = await runProcess(command.binary, command.args, { cwd: input.cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    }
    const self = await isolateAgentCommand({ ...input, binary: process.execPath, args: ['-e', 'process.exit(process.pid > 0 ? 0 : 1)'] });
    expect(self.ok).toBe(true); if (!self.ok) return;
    expect((await runProcess(self.binary, self.args, { cwd: input.cwd, env: self.env, timeoutMs: 5000 })).exitCode).toBe(0);
  });

  // Codex reads /proc/self/exe from a worker thread while loading its configuration; the seccomp
  // notification names the thread, and its /proc/<tid>/stat parent is the launcher, not the agent.
  // 2026-12-16, from anthropics/sandbox-runtime's fixes: every check here ran in the supervisor, so a call it never saw
  // passed unchecked. A 32-bit system call, io_uring, a new namespace (unshare + mount puts any folder under an allowed
  // path), a signal to every process (kill -1), a pidfd of a process outside, a datagram through sendmsg, a VM socket and
  // a resolver socket path climbing out with ".." each reached past the sandbox.
  it.skipIf(process.platform !== 'linux')('refuses the system calls that would reach past the supervisor', async () => {
    // A launcher that fails its own probe would pass this test unseen.
    expect(await probeAgentIsolation()).toMatchObject({ supported: true });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-escapes-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    const source = String.raw`#define _GNU_SOURCE
#include <errno.h>
#include <netinet/in.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>
static void report(const char *name, long rc) { printf("%s:%d\n", name, rc < 0 ? errno : 0); }
int main(int argc, char **argv) {
  pid_t outside = (pid_t)atoi(argv[1]);
#if defined(__x86_64__)
  long r; __asm__ volatile("int $0x80" : "=a"(r) : "a"(20) : "memory");
  printf("compat:%d\n", r == (long)getpid() ? 0 : 1);
#else
  printf("compat:1\n");
#endif
  report("unshare", unshare(CLONE_NEWUSER | CLONE_NEWNS));
  unsigned char params[120]; memset(params, 0, sizeof(params));
  report("io_uring", syscall(__NR_io_uring_setup, 1, params));
  report("kill_all", kill(-1, 0));
  report("pidfd_open", syscall(__NR_pidfd_open, outside, 0));
  siginfo_t info; memset(&info, 0, sizeof(info)); info.si_code = SI_QUEUE;
  report("sigqueue", syscall(__NR_rt_sigqueueinfo, outside, 0, &info));
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in to; memset(&to, 0, sizeof(to)); to.sin_family = AF_INET; to.sin_port = htons(9); to.sin_addr.s_addr = htonl(0x7f000001);
  char byte = 'x'; struct iovec iov = { &byte, 1 };
  struct msghdr mh; memset(&mh, 0, sizeof(mh)); mh.msg_name = &to; mh.msg_namelen = sizeof(to); mh.msg_iov = &iov; mh.msg_iovlen = 1;
  report("sendmsg", sendmsg(udp, &mh, 0));
  struct mmsghdr mm; memset(&mm, 0, sizeof(mm)); mm.msg_hdr = mh;
  report("sendmmsg", sendmmsg(udp, &mm, 1, 0));
  int vs = socket(40, SOCK_STREAM, 0);
  if (vs < 0) printf("vsock:%d\n", EACCES);
  else { unsigned char sa[16]; memset(sa, 0, sizeof(sa)); sa[0] = 40; sa[4] = 1; sa[8] = 2; report("vsock", connect(vs, (struct sockaddr *)sa, sizeof(sa))); }
  int un = socket(AF_UNIX, SOCK_STREAM, 0);
  struct sockaddr_un ua; memset(&ua, 0, sizeof(ua)); ua.sun_family = AF_UNIX;
  strcpy(ua.sun_path, "/run/systemd/resolve/../../orqestria-no-such-socket");
  report("unix_dotdot", connect(un, (struct sockaddr *)&ua, sizeof(ua)));
  return 0;
}
`;
    await writeFile(join(dir, 'probe.c'), source);
    const build = await runProcess('cc', ['-O0', join(dir, 'probe.c'), '-o', join(dir, 'probe')], { cwd: dir, timeoutMs: 30_000 });
    expect(build.exitCode, build.stderr).toBe(0);
    const command = await isolateAgentCommand({ binary: join(dir, 'probe'), args: [String(process.pid)], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], runsProjectCode: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 20_000 });
      expect(result.exitCode, result.stderr).toBe(0);
      const answers = Object.fromEntries(result.stdout.trim().split('\n').map((line) => line.split(':')));
      const refused = (code: string) => ['1', '13'].includes(code); // EPERM or EACCES: the sandbox said no.
      for (const name of ['compat', 'unshare', 'io_uring', 'kill_all', 'pidfd_open', 'sigqueue', 'sendmsg', 'sendmmsg', 'vsock', 'unix_dotdot']) {
        expect(refused(answers[name]), `${name}: ${result.stdout}`).toBe(true);
      }
    } finally { await command.cleanup?.(); }
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('lets an app window reach its own X display and no other local socket', async () => {
    expect(await probeAgentIsolation()).toMatchObject({ supported: true });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-display-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(runtime); await mkdir(cwd);
    // A display number no X server uses: its socket, by path and by its abstract name, as X clients reach it.
    const display = 900 + Math.floor(Math.random() * 90);
    const socket = `/tmp/.X11-unix/X${display}`;
    await mkdir('/tmp/.X11-unix', { recursive: true });
    const other = join(dir, 'other.sock');
    const servers = [socket, `\0${socket}`, other].map((path) => createServer((peer) => peer.end()).listen(path));
    await Promise.all(servers.map((server) => new Promise((ok) => server.once('listening', ok))));
    const script = `const net = require('node:net');
const reach = (path) => new Promise((ok) => net.connect(path).on('connect', function () { this.destroy(); ok('ok'); }).on('error', (e) => ok(e.code)));
Promise.all([${JSON.stringify(socket)}, ${JSON.stringify(`\0${socket}`)}, ${JSON.stringify(other)}].map(reach)).then((a) => console.log(process.env.DISPLAY + ' ' + a.join(' ')));`;
    const run = async (apps: boolean) => {
      const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [],
        runsProjectCode: true, ...(apps ? { desktopApps: true, display: `:${display}` } : {}) });
      expect(command.ok).toBe(true); if (!command.ok) return '';
      try {
        const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
        expect(result.exitCode, result.stderr).toBe(0);
        return result.stdout.trim();
      } finally { await command.cleanup?.(); }
    };
    try {
      const [shown, path, abstract, elsewhere] = (await run(true)).split(' ');
      expect([shown, path, abstract]).toEqual([`:${display}`, 'ok', 'ok']);
      expect(elsewhere).not.toBe('ok');
      const closed = (await run(false)).split(' ');
      expect(closed.slice(1).every((answer) => answer !== 'ok'), closed.join(' ')).toBe(true);
    } finally { servers.forEach((server) => server.close()); }
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('lets a worker thread read its own /proc/self and /proc/thread-self', async () => {
    const status = await probeAgentIsolation();
    expect(status).toMatchObject({ supported: true, kind: 'linux-bwrap' });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-thread-self-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(dir, 'work');
    await mkdir(root); await mkdir(cwd);
    const script = `const { Worker } = require('node:worker_threads');
new Worker("const fs=require('node:fs');fs.readlinkSync('/proc/self/exe');fs.readFileSync('/proc/self/cgroup');fs.readFileSync('/proc/thread-self/stat');", { eval: true })
  .on('error', (e) => { console.error(e.code, e.path); process.exit(40); }).on('exit', (code) => process.exit(code));`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally { await command.cleanup?.(); }
  });

  // Without the resolver a CLI cannot reach its own service: WSL links /etc/resolv.conf under /mnt, and
  // systemd-resolved names a server on loopback. Runs on a machine set up either way, with a network.
  it.skipIf(process.platform !== 'linux' || !resolvesNames)('resolves names inside the protection the way this system is set up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-resolver-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(dir, 'work');
    await mkdir(root); await mkdir(cwd);
    const script = "require('node:dns').lookup('example.com', (e) => { if (e) { console.error(e.code); process.exit(40); } process.exit(0); });";
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 15_000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally { await command.cleanup?.(); }
  }, 30_000);

  it.skipIf(process.platform !== 'linux')('blocks WSL Windows mount and interop paths unless explicitly granted', async () => {
    const status = await probeAgentIsolation();
    expect(status).toMatchObject({ supported: true, kind: 'linux-bwrap' });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-wsl-interop-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(dir, 'work');
    await mkdir(root); await mkdir(cwd);
    const script = `const fs=require('node:fs');
for(const p of ['/mnt/c/Windows/System32/cmd.exe','/mnt/c/Users','/run/WSL/1_interop','/init']){
  try{fs.openSync(p,'r');process.exit(90)}catch(e){if(!['EACCES','EPERM'].includes(e.code))process.exit(91)}
}`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
    } finally { await command.cleanup?.(); }
  });

  it.each([
    ['codex', '.codex', ['.sqlite-maintenance.lock', 'models_cache.json', 'models_cache.desktop.json', 'queue_9.sqlite-wal', 'future.db', 'log/codex-tui.log', 'run.log'],
      ['config.toml', 'hooks.json', 'AGENTS.md', 'plugins/cache.json', 'skills/x.lock', 'shell_snapshots/s.sh', 'tmp/arg0/codex', 'packages/x.sqlite']],
    ['claude-code', '.claude', ['history.lock', 'stats-cache.json', 'logs/today.log'], ['settings.json', 'CLAUDE.md', 'plugins/marketplace.lock', 'hooks/run.sh']],
  ] as const)('lets %s write the data files of its own folder a new version may add, never its settings, code or instructions', async (provider, folder, allowed, refused) => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-cli-data-')); dirs.push(dir);
    const owner = join(dir, 'owner'); const root = join(dir, 'runtime'); const cwd = join(dir, 'work');
    await Promise.all([owner, root, cwd].map((path) => mkdir(path)));
    for (const sub of ['log', 'logs', 'plugins', 'skills', 'shell_snapshots', 'tmp/arg0', 'packages', 'hooks']) await mkdir(join(owner, folder, sub), { recursive: true });
    const script = `const fs=require('node:fs'),path=require('node:path');const home=path.join(process.env.HOME,${JSON.stringify(folder)});
const tryWrite=(f)=>{try{fs.writeFileSync(path.join(home,f),'x');return true}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e;return false}};
process.stdout.write(JSON.stringify({allowed:${JSON.stringify(allowed)}.filter(f=>!tryWrite(f)),refused:${JSON.stringify(refused)}.filter(tryWrite)}));`;
    const ownEnv: NodeJS.ProcessEnv = { ...process.env, HOME: owner }; delete ownEnv.CODEX_HOME; delete ownEnv.CLAUDE_CONFIG_DIR;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: root,
      denyReadDirs: [], denyReadFiles: [], provider, env: ownEnv });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ allowed: [], refused: [] });
    } finally { await command.cleanup?.(); }
  });

  it('names what it blocked, home-relative, where the run itself cannot reach the list', async (context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'orqestria-blocked-'))); dirs.push(dir);
    const owner = join(dir, 'owner'); const root = join(owner, '.orq'); const cwd = join(dir, 'work');
    await Promise.all([owner, root, cwd].map((path) => mkdir(path, { recursive: true })));
    await writeFile(join(owner, 'kept.txt'), 'unchanged'); await writeFile(join(root, 'secret.txt'), 'hidden');
    const script = `const fs=require('node:fs');
for(const p of ['/mnt/c/Users']){try{fs.readdirSync(p)}catch{}}
try{fs.readFileSync(${JSON.stringify(join(root, 'secret.txt'))})}catch{}
try{fs.writeFileSync(${JSON.stringify(join(owner, 'kept.txt'))},'changed')}catch{}
fs.writeFileSync('allowed.txt','ok');`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script], cwd, runtimeHome: root,
      denyReadDirs: [], denyReadFiles: [], env: { ...process.env, HOME: owner } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
      const blocked = await command.blocked?.();
      expect(blocked).toEqual(expect.arrayContaining(['write ~/kept.txt', 'read ~/.orq/secret.txt', ...(process.platform === 'linux' ? ['read /mnt/c/Users'] : [])]));
      expect(blocked!.indexOf('write ~/kept.txt'), JSON.stringify(blocked)).toBe(0);
      expect(blocked!.some((line) => line.includes('allowed.txt'))).toBe(false);
    } finally { await command.cleanup?.(); }
  }, 30_000);

  it('rejects whole /mnt or /mnt/<drive> roots as project paths while allowing a selected local NTFS project path', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-wsl-project-')); dirs.push(dir);
    const root = join(dir, 'runtime'); await mkdir(root, { recursive: true });
    expect(await isolateAgentCommand({ binary: process.execPath, args: ['-e', ''], cwd: '/mnt', runtimeHome: root, denyReadDirs: [], denyReadFiles: [] }))
      .toEqual({ ok: false, reason: 'invalid_paths' });
    expect(await isolateAgentCommand({ binary: process.execPath, args: ['-e', ''], cwd: '/mnt/c', runtimeHome: root, denyReadDirs: [], denyReadFiles: [] }))
      .toEqual({ ok: false, reason: 'invalid_paths' });
  });

  it.skipIf(process.platform !== 'linux')('allows a selected /mnt/<drive>/<project> folder while blocking sibling Windows paths and .exe execution', async () => {
    const status = await probeAgentIsolation();
    expect(status).toMatchObject({ supported: true, kind: 'linux-bwrap' });
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-wsl-ntfs-')); dirs.push(dir);
    const root = join(dir, 'runtime'); await mkdir(root, { recursive: true });
    const mountBase = join(process.env.ORQESTRIA_TEST_MOUNT_ROOT ?? '/mnt', `orqtest_${process.pid}_${Date.now()}`);
    const projectDir = join(mountBase, 'Users', 'Alice', 'Repo');
    const siblingSecret = join(mountBase, 'Users', 'Alice', 'Secret');
    await mkdir(projectDir, { recursive: true });
    await mkdir(siblingSecret, { recursive: true });
    dirs.push(mountBase);
    await writeFile(join(projectDir, 'README.md'), 'hello-wsl-project');
    await writeFile(join(projectDir, 'tool.exe'), '#!/bin/sh\necho nope\n', { mode: 0o755 });
    await writeFile(join(siblingSecret, 'passwords.txt'), 'secret-ntfs');
    const script = `const fs=require('node:fs'),cp=require('node:child_process');
const proj=process.argv[1],secret=process.argv[2],anc=process.argv[3];
if(!fs.statSync(anc).isDirectory())process.exit(40);
if(fs.readFileSync(proj+'/README.md','utf8')!=='hello-wsl-project')process.exit(41);
fs.writeFileSync(proj+'/out.txt','written');
try{fs.readdirSync(anc);process.exit(42)}catch(e){if(!['EACCES','EPERM'].includes(e.code))process.exit(43)}
try{fs.readFileSync(secret+'/passwords.txt','utf8');process.exit(44)}catch(e){if(!['EACCES','EPERM'].includes(e.code))process.exit(45)}
const r=cp.spawnSync(proj+'/tool.exe',[]);
if(r.error?.code!=='EACCES'&&r.error?.code!=='EPERM')process.exit(46);`;
    const command = await isolateAgentCommand({
      binary: process.execPath,
      args: ['-e', script, projectDir, siblingSecret, join(mountBase, 'Users', 'Alice')],
      cwd: projectDir,
      runtimeHome: root,
      denyReadDirs: [],
      denyReadFiles: [],
    });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd: projectDir, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, `${result.stdout} ${result.stderr}`).toBe(0);
      expect(await readFile(join(projectDir, 'out.txt'), 'utf8')).toBe('written');
    } finally { await command.cleanup?.(); }
  });

  it('keeps a detached descendant denied after its parent exits and new credentials appear', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-detached-isolation-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(dir, 'work'); await mkdir(root); await mkdir(cwd);
    const output = join(cwd, 'result'); const credential = join(root, 'future-token');
    const child = `const fs=require('node:fs');setTimeout(()=>{let result='denied';try{fs.readFileSync(${JSON.stringify(credential)});result='EXPOSED';}catch{}fs.writeFileSync(${JSON.stringify(output)},result)},300)`;
    const parent = `const cp=require('node:child_process');const child=cp.spawn(process.execPath,['-e',${JSON.stringify(child)}],{detached:true,stdio:'ignore',env:process.env});child.unref();`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', parent], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    expect((await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 })).exitCode).toBe(0);
    await writeFile(credential, 'new-owner-credential');
    let result = '';
    for (let attempt = 0; attempt < 40 && !result; attempt += 1) {
      result = await readFile(output, 'utf8').catch(() => '');
      if (!result) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(result).toBe('denied');
  });

  it('accepts npm bin links whose final target stays inside the same protected directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-internal-bin-')); dirs.push(dir);
    const root = join(dir, 'publish'); const modules = join(root, 'tools', 'vercel', 'node_modules');
    await mkdir(join(modules, '.bin'), { recursive: true });
    await mkdir(join(modules, 'acorn', 'bin'), { recursive: true });
    await writeFile(join(modules, 'acorn', 'bin', 'acorn'), 'protected-tool');
    await symlink('../acorn/bin/acorn', join(modules, '.bin', 'acorn'));
    await symlink('acorn', join(modules, '.bin', 'parser'));
    await symlink('acorn', join(modules, 'package-alias'));
    expect(await protectedAgentFilesSafe([root], [])).toBe(true);
  });

  it('accepts npm package hardlinks only when all inode aliases stay inside the same protected directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-internal-hardlink-')); dirs.push(dir);
    const root = join(dir, 'publish'); const modules = join(root, 'node_modules');
    await mkdir(join(modules, '@esbuild', 'darwin-arm64', 'bin'), { recursive: true });
    await mkdir(join(modules, 'esbuild', 'bin'), { recursive: true });
    const native = join(modules, '@esbuild', 'darwin-arm64', 'bin', 'esbuild');
    await writeFile(native, 'protected-tool'); await link(native, join(modules, 'esbuild', 'bin', 'esbuild'));
    expect(await protectedAgentFilesSafe([root], [])).toBe(true);
  });

  it.each(['external', 'other-protected-root', 'symlink', 'directory-alias'] as const)(
    'refuses hardlinks with an unaccounted external alias despite %s coverage', async (kind) => {
      const dir = await mkdtemp(join(tmpdir(), 'orqestria-hardlink-boundary-')); dirs.push(dir);
      const root = join(dir, 'protected'); const outside = join(dir, 'outside');
      await mkdir(join(root, 'package'), { recursive: true }); await mkdir(outside);
      const target = join(root, 'package', 'tool'); await writeFile(target, 'protected-tool');
      await link(target, join(outside, 'alias'));
      if (kind === 'external') await link(target, join(root, 'second'));
      if (kind === 'symlink') await symlink('package/tool', join(root, 'alias'));
      if (kind === 'directory-alias') await symlink('package', join(root, 'alias'));
      expect(await protectedAgentFilesSafe(kind === 'other-protected-root' ? [root, outside] : [root], [])).toBe(false);
    },
  );

  it.each(['external', 'other-protected-root', 'broken', 'link-cycle', 'directory-cycle', 'hardlink'] as const)(
    'refuses a protected directory with an unsafe %s target', async (kind) => {
      const dir = await mkdtemp(join(tmpdir(), 'orqestria-link-boundary-')); dirs.push(dir);
      const root = join(dir, 'protected'); const outside = join(dir, 'outside');
      await mkdir(join(root, 'package'), { recursive: true }); await mkdir(outside);
      await writeFile(join(root, 'package', 'tool'), 'protected-tool');
      await writeFile(join(outside, 'tool'), 'outside-tool');
      if (kind === 'hardlink') await link(join(root, 'package', 'tool'), join(outside, 'alias'));
      else if (kind === 'link-cycle') {
        await symlink('second', join(root, 'first')); await symlink('first', join(root, 'second'));
      } else {
        const target = kind === 'broken' ? 'missing' : kind === 'directory-cycle' ? '.' : outside;
        await symlink(target, join(root, 'alias'));
      }
      expect(await protectedAgentFilesSafe(kind === 'other-protected-root' ? [root, outside] : [root], [])).toBe(false);
    },
  );

  it('refuses exact protected-file symlinks even when their target is protected', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-protected-file-link-')); dirs.push(dir);
    await writeFile(join(dir, 'token'), 'protected'); await symlink('token', join(dir, 'alias'));
    expect(await protectedAgentFilesSafe([dir], [join(dir, 'alias')])).toBe(false);
  });

  it('keeps internal npm link aliases and targets unreadable inside the real sandbox', async (context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-internal-link-sandbox-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'work'); const root = join(runtime, 'publish');
    const modules = join(root, 'tools', 'vercel', 'node_modules');
    for (const path of [cwd, join(modules, '.bin'), join(modules, 'acorn', 'bin')]) await mkdir(path, { recursive: true });
    const target = join(modules, 'acorn', 'bin', 'acorn'); const alias = join(modules, '.bin', 'acorn');
    const hardlink = join(modules, 'acorn', 'bin', 'another-acorn');
    await writeFile(target, 'protected-tool'); await symlink('../acorn/bin/acorn', alias); await link(target, hardlink);
    const command = await isolateAgentCommand({ binary: process.execPath,
      args: ['-e', `const fs=require('node:fs');const denied=[];for(const p of process.argv.slice(1)){try{fs.readFileSync(p);process.exit(20)}catch(error){if(!['EACCES','EPERM'].includes(error.code))throw error;denied.push(p)}}process.stdout.write(JSON.stringify(denied));`, alias, target, hardlink],
      cwd, runtimeHome: runtime, denyReadDirs: [root], denyReadFiles: [] });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([alias, target, hardlink]);
    } finally { await command.cleanup?.(); }
  });

  // Windows has no OS sandbox for a run (the run guard watches the project folder instead).
  it.skipIf(process.platform === 'win32')('denies context roots and their aliases without treating repository links as credential links', async () => {
    expect((await probeAgentIsolation()).supported).toBe(true);
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-context-deny-')); dirs.push(dir);
    const runtime = join(dir, 'runtime'); const cwd = join(runtime, 'work'); const repo = join(dir, 'repo');
    const dependencies = join(dir, 'shared-dependencies'); const alias = join(dir, 'repo-alias');
    for (const path of [cwd, repo, dependencies]) await mkdir(path, { recursive: true });
    await writeFile(join(cwd, 'input'), 'selected context'); await writeFile(join(repo, 'private'), 'excluded repository');
    await writeFile(join(dependencies, 'package'), 'shared package');
    await symlink(dependencies, join(repo, 'node_modules')); await symlink(repo, alias);
    // This remains unsafe for credential directories. A repository is a content exclusion instead.
    expect(await protectedAgentFilesSafe([repo], [])).toBe(false);
    const code = `const fs=require('node:fs');for(const path of process.argv.slice(1)){try{fs.readFileSync(path);process.exit(20)}catch(error){if(!['EACCES','EPERM'].includes(error.code))throw error}}process.stdout.write(fs.readFileSync('input','utf8'));`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', code, join(repo, 'private'), join(alias, 'private')],
      cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], contextReadDenyDirs: [alias], readOnly: true });
    expect(command.ok).toBe(true); if (!command.ok) return;
    try {
      const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 5000 });
      expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout).toBe('selected context');
    } finally { await command.cleanup?.(); }
  });

  it('refuses pre-existing hard links and symlinks in protected authority files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-unsafe-alias-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(root, 'agent-work');
    await mkdir(cwd, { recursive: true }); await writeFile(join(root, 'token'), 'owner');
    await link(join(root, 'token'), join(cwd, 'alias'));
    expect(await protectedAgentFilesSafe([], [join(root, 'token')])).toBe(false);
    const status = await probeAgentIsolation();
    if (status.supported) expect(await isolateAgentCommand({ binary: process.execPath, args: [], cwd, runtimeHome: root, denyReadDirs: [], denyReadFiles: [join(root, 'token')] })).toEqual({ ok: false, reason: 'unsafe_links' });
    await rm(join(cwd, 'alias'));
    expect(await protectedAgentFilesSafe([], [join(root, 'token')])).toBe(true);
    await mkdir(join(root, 'secrets')); await symlink(join(root, 'token'), join(root, 'secrets', 'alias'));
    expect(await protectedAgentFilesSafe([join(root, 'secrets')], [])).toBe(false);
  });

  it('refuses an exception that would expose the whole runtime home', async () => {
    const status = await probeAgentIsolation(); if (!status.supported) return;
    expect(await isolateAgentCommand({ binary: process.execPath, args: [], cwd: process.cwd(), runtimeHome: process.cwd(), denyReadDirs: [], denyReadFiles: [] })).toEqual({ ok: false, reason: 'invalid_paths' });
  });

  it.for(['token', 'runtime', 'secrets'] as const)('does not turn a selected read alias into access to protected %s', async (target, context) => {
    const status = await probeAgentIsolation();
    if (!status.supported) { context.skip(`OS isolation unavailable: ${status.reason}`); return; }
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-selected-alias-')); dirs.push(dir);
    const root = join(dir, 'runtime'); const cwd = join(root, 'work'); const owner = join(dir, 'owner');
    const secrets = join(root, 'secrets'); const token = join(root, 'token');
    await Promise.all([cwd, owner, secrets].map(path => mkdir(path, { recursive: true })));
    await writeFile(token, 'private-authority');
    const alias = join(cwd, 'selected');
    await symlink(target === 'token' ? token : target === 'runtime' ? root : secrets, alias, target === 'token' ? 'file' : 'dir');
    const command = await isolateAgentCommand({ binary: process.execPath, args: [], cwd, runtimeHome: root,
      authorityHome: owner, env: { ...process.env, HOME: owner }, denyReadDirs: [secrets], denyReadFiles: [token], readPaths: [alias] });
    expect(command).toEqual({ ok: false, reason: 'invalid_paths' });
    expect(await readFile(token, 'utf8')).toBe('private-authority');
  });
});

describe('desktopAppRefusals', () => {
  it('picks the window services a browser asked for, and nothing a file or network refusal says', async () => {
    const { desktopAppRefusals } = await import('../src/isolation.ts');
    expect(desktopAppRefusals(['write ~/Library/Caches/electron', 'mach-lookup com.apple.windowserver.active', 'mach-lookup org.chromium.Chromium.MachPortRendezvousServer.81', 'mach-lookup com.apple.SecurityServer', 'connect 10.0.0.1:443']))
      .toEqual(['mach-lookup com.apple.windowserver.active', 'mach-lookup org.chromium.Chromium.MachPortRendezvousServer.81']);
  });

  it('sees no app start in the services every run asks for, without a window', async () => {
    const { desktopAppRefusals } = await import('../src/isolation.ts');
    expect(desktopAppRefusals(['mach-lookup com.apple.coreservices.launchservicesd', 'mach-lookup com.apple.SystemConfiguration.DNSConfiguration', 'mach-lookup com.apple.system.opendirectoryd.libinfo'])).toEqual([]);
  });
});
