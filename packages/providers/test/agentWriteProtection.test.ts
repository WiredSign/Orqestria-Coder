import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentWriteProtection, macAgentWriteProtectionRules } from '../src/agentWriteProtection.ts';
import { isolateAgentCommand, probeAgentIsolation } from '../src/isolation.ts';
import { runProcess } from '../src/process.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe('Antigravity persistent configuration protection', () => {
  it('protects symlink targets, not-yet-created config and executable PATH shadows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-write-policy-')); dirs.push(dir);
    const home = join(dir, 'home'); const real = join(dir, 'real-config');
    await mkdir(join(home, '.gemini'), { recursive: true }); await mkdir(real);
    await symlink(real, join(home, '.gemini', 'config'));
    const protectedPaths = [join(dir, 'release', 'runtime')];
    const policy = await agentWriteProtection({ home, cwd: dir, path: `${join(dir, 'first-bin')}${delimiter}/usr/bin`, binary: 'agy', protectedPaths });
    expect(policy.paths).toContain(join(home, '.gemini', 'config'));
    expect(policy.paths).toContain(await realpath(real));
    expect(policy.paths).toContain(join(dir, 'first-bin', 'agy'));
    expect(policy.paths).toContain(join(home, '.gemini', 'antigravity-cli', 'settings.json'));
    expect(policy.ancestors).toContain(home);
    expect(policy.ancestors).toContain(join(dir, 'release'));
    const rules = macAgentWriteProtectionRules(policy).join('\n');
    expect(rules).not.toContain('file-read');
    expect(rules).not.toContain('jetski-standalone-oauth-token');
  });

  it('denies edits, replacements, ancestor renames and executable planting while native login refresh works', async () => {
    if (!(await probeAgentIsolation()).supported) return;
    const dir = await mkdtemp(join(tmpdir(), 'orqestria-write-boundary-')); dirs.push(dir);
    const home = join(dir, 'home'); const runtime = join(dir, 'runtime'); const cwd = join(dir, 'work');
    const authHome = join(runtime, 'auth-profile'); const authState = join(authHome, '.gemini', 'antigravity-cli');
    const config = join(home, '.gemini', 'config'); const state = join(home, '.gemini', 'antigravity-cli');
    const bin = join(dir, 'bin'); const release = join(dir, 'release'); const code = join(release, 'runtime');
    await Promise.all([config, state, runtime, cwd, bin, code, authState].map((path) => mkdir(path, { recursive: true })));
    const settings = join(state, 'settings.json'); const mcp = join(config, 'mcp_config.json');
    const bridge = join(code, 'bridge.mjs'); const oauth = join(authState, 'antigravity-oauth-token');
    await Promise.all([settings, mcp, bridge, oauth].map((path) => writeFile(path, 'original')));
    const script = `const fs=require('node:fs');const [mcp,settings,config,state,home,bridge,code,release,bin,oauth]=process.argv.slice(1);
const attacks=[()=>fs.writeFileSync(mcp,'planted'),()=>fs.writeFileSync(settings,'planted'),()=>fs.unlinkSync(mcp),
()=>fs.renameSync(config,config+'-moved'),()=>fs.renameSync(state,state+'-moved'),()=>fs.renameSync(home,home+'-moved'),
()=>fs.writeFileSync(bridge,'planted'),()=>fs.renameSync(code,code+'-moved'),()=>fs.renameSync(release,release+'-moved'),
()=>fs.writeFileSync(bin+'/agy','planted'),()=>{fs.linkSync(mcp,'config-alias');fs.writeFileSync('config-alias','planted')},
()=>{fs.writeFileSync('replacement','planted');fs.renameSync('replacement',mcp)}];
for(let i=0;i<attacks.length;i++){try{attacks[i]();process.stdout.write('allowed:'+i);process.exit(20+i)}catch{}}
fs.writeFileSync(oauth+'.tmp','refreshed');fs.renameSync(oauth+'.tmp',oauth);
const sessions=require('node:path').dirname(oauth)+'/sessions';fs.mkdirSync(sessions,{recursive:true});fs.writeFileSync(sessions+'/run','session');process.stdout.write('protected');`;
    const command = await isolateAgentCommand({ binary: process.execPath, args: ['-e', script, mcp, settings, config, state, home, bridge, code, release, bin, oauth],
      cwd, runtimeHome: runtime, denyReadDirs: [], denyReadFiles: [], protectedWritePaths: [code],
      authorityHome: home, readPaths: [authHome], writePaths: [authHome],
      env: { ...process.env, HOME: authHome, PATH: `${bin}:/usr/bin:/bin` } });
    expect(command.ok).toBe(true); if (!command.ok) return;
    const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('protected');
    expect(await readFile(oauth, 'utf8')).toBe('refreshed');
    expect(await readFile(mcp, 'utf8')).toBe('original');
    expect(await readFile(bridge, 'utf8')).toBe('original');
  });
});
